//! Process-wide directory subscriptions. Never hold the routing lock while
//! registering an OS watch or calling a subscriber (both can re-enter notify).
use notify::{EventHandler, RecommendedWatcher, RecursiveMode, Watcher};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock, Weak},
};

type Handler = Mutex<Box<dyn EventHandler>>;
#[derive(Default)]
struct Route {
    recursive: bool,
    listeners: Vec<(Weak<Handler>, RecursiveMode)>,
}
type Routes = Arc<Mutex<HashMap<PathBuf, Route>>>;
static HUB: OnceLock<Mutex<Option<(RecommendedWatcher, Routes)>>> = OnceLock::new();

fn dispatch(routes: &Routes, res: notify::Result<notify::Event>) {
    let Ok(ev) = res else { return };
    let mut targets = Vec::new();
    if let Ok(routes) = routes.lock() {
        for path in &ev.paths {
            for parent in path.ancestors() {
                let Some(route) = routes.get(parent) else {
                    continue;
                };
                for (weak, mode) in &route.listeners {
                    if *mode == RecursiveMode::NonRecursive
                        && parent != path
                        && path.parent() != Some(parent)
                    {
                        continue;
                    }
                    if let Some(h) = weak.upgrade() {
                        if !targets.iter().any(|other| Arc::ptr_eq(other, &h)) {
                            targets.push(h);
                        }
                    }
                }
            }
        }
    }
    for h in targets {
        if let Ok(mut handler) = h.lock() {
            handler.handle_event(Ok(ev.clone()));
        }
    }
}

pub(crate) struct Subscription(Arc<Handler>);
impl Subscription {
    pub fn new(handler: impl EventHandler + 'static) -> notify::Result<Self> {
        let mut hub = HUB.get_or_init(Default::default).lock().unwrap();
        if hub.is_none() {
            let routes = Routes::default();
            let r = routes.clone();
            *hub = Some((
                notify::recommended_watcher(move |event| dispatch(&r, event))?,
                routes,
            ));
        }
        Ok(Self(Arc::new(Mutex::new(Box::new(handler)))))
    }
    pub fn watch(&mut self, dir: &Path, mode: RecursiveMode) -> notify::Result<()> {
        let mut hub = HUB.get().unwrap().lock().unwrap();
        let (watcher, routes) = hub.as_mut().unwrap();
        let current = routes.lock().unwrap().get(dir).map(|r| r.recursive);
        if current.is_none() || (current == Some(false) && mode == RecursiveMode::Recursive) {
            if current.is_some() {
                watcher.unwatch(dir)?;
            }
            if let Err(err) = watcher.watch(dir, mode) {
                if current.is_some() {
                    let _ = watcher.watch(dir, RecursiveMode::NonRecursive);
                }
                return Err(err);
            }
        }
        let mut routes = routes.lock().unwrap();
        let route = routes.entry(dir.to_owned()).or_default();
        route.recursive |= mode == RecursiveMode::Recursive;
        route.listeners.push((Arc::downgrade(&self.0), mode));
        Ok(())
    }
    pub fn unwatch(&mut self, dir: &Path) -> notify::Result<()> {
        let mut hub = HUB.get().unwrap().lock().unwrap();
        let (watcher, routes) = hub.as_mut().unwrap();
        let mut map = routes.lock().unwrap();
        if let Some(route) = map.get_mut(dir) {
            route
                .listeners
                .retain(|(weak, _)| weak.upgrade().is_some_and(|h| !Arc::ptr_eq(&h, &self.0)));
            if route.listeners.is_empty() {
                map.remove(dir);
                drop(map);
                watcher.unwatch(dir)?;
            }
        }
        Ok(())
    }
}

#[test]
fn shared_watch_routes_by_depth_and_deduplicates() {
    use std::sync::mpsc;
    let d = tempfile::tempdir().unwrap();
    let (a, ra) = mpsc::channel();
    let (b, rb) = mpsc::channel();
    let mut x = Subscription::new(a).unwrap();
    let mut y = Subscription::new(b).unwrap();
    x.watch(d.path(), RecursiveMode::Recursive).unwrap();
    y.watch(d.path(), RecursiveMode::NonRecursive).unwrap();
    let routes = HUB
        .get()
        .unwrap()
        .lock()
        .unwrap()
        .as_ref()
        .unwrap()
        .1
        .clone();
    dispatch(
        &routes,
        Ok(notify::Event::default().add_path(d.path().join("child/file"))),
    );
    assert!(ra.try_recv().is_ok() && rb.try_recv().is_err());
    x.unwatch(d.path()).unwrap();
    dispatch(
        &routes,
        Ok(notify::Event::default().add_path(d.path().join("file"))),
    );
    assert!(ra.try_recv().is_err() && rb.try_recv().is_ok());
    y.unwatch(d.path()).unwrap();
}
