//! Group only the floating-ball projection. Keep original session state and read
//! identity intact so a child alert never looks like a second parent event.
use std::collections::{HashMap, HashSet};

pub(crate) trait BallRow: Sized {
    fn id(&self) -> &str;
    fn children(&mut self) -> &mut Vec<Self>;
    fn state(&self) -> &str;
    fn unread(&self) -> bool;
}

impl BallRow for crate::orca::OrcaFloatingBallSession {
    fn id(&self) -> &str {
        &self.orca_session_id
    }
    fn children(&mut self) -> &mut Vec<Self> {
        &mut self.children
    }
    fn state(&self) -> &str {
        &self.state
    }
    fn unread(&self) -> bool {
        self.unread
    }
}

impl BallRow for crate::t3code::T3FloatingBallSession {
    fn id(&self) -> &str {
        &self.thread_id
    }
    fn children(&mut self) -> &mut Vec<Self> {
        &mut self.children
    }
    fn state(&self) -> &str {
        &self.state
    }
    fn unread(&self) -> bool {
        self.is_unread
    }
}

#[derive(Default)]
pub(crate) struct Counts {
    pub live: usize,
    pub working: usize,
    pub blocked: usize,
    pub waiting: usize,
    pub unread: usize,
}

#[derive(Clone, Default)]
struct GroupState {
    blocked: bool,
    working: bool,
    waiting: bool,
    unread: bool,
}

// A missing/archived/settled owner is absent from rows. Stop there, promoting
// its child to a root. Broken cyclic links must never swallow a live session.
pub(crate) fn group_rows<T: BallRow>(
    rows: Vec<T>,
    parents: &HashMap<String, String>,
) -> (Vec<T>, Counts) {
    let index: HashMap<_, _> = rows.iter().enumerate().map(|(i, r)| (r.id(), i)).collect();
    let links: Vec<_> = rows
        .iter()
        .map(|r| {
            parents
                .get(r.id())
                .and_then(|p| index.get(p.as_str()))
                .copied()
        })
        .collect();
    let mut roots = vec![None; rows.len()];
    let mut buckets = HashMap::<usize, Vec<usize>>::new();
    let mut counts = Counts::default();
    let mut assigned = HashSet::new();
    // Retain quiet owners only when at least one descendant is notable.
    for (i, row) in rows.iter().enumerate() {
        if row.state() == "idle" && !row.unread() {
            continue;
        }
        let mut path = vec![i];
        let mut seen = HashSet::from([i]);
        while let Some(parent) = links[*path.last().unwrap()] {
            if !seen.insert(parent) {
                path.truncate(1);
                break;
            }
            path.push(parent);
        }
        let root = path.pop().unwrap();
        let state = roots[root].get_or_insert_with(GroupState::default);
        state.blocked |= row.state() == "blocked";
        state.working |= row.state() == "working";
        state.waiting |= row.state() == "waiting";
        state.unread |= row.unread();
        if let Some(child) = path.pop() {
            if assigned.insert(child) {
                buckets.entry(root).or_default().push(child);
            }
            // Deeper work is metadata for the child summary/read cascade only.
            if child != i {
                buckets.entry(child).or_default().push(i);
            }
        }
    }
    let mut rows: Vec<_> = rows.into_iter().map(Some).collect();
    let mut grouped = Vec::new();
    for (i, root) in roots.into_iter().enumerate() {
        let Some(GroupState {
            blocked,
            working,
            waiting,
            unread,
        }) = root
        else {
            continue;
        };
        counts.live += usize::from(blocked || working || waiting);
        counts.blocked += usize::from(blocked);
        counts.working += usize::from(!blocked && working);
        counts.waiting += usize::from(!blocked && !working && waiting);
        counts.unread += usize::from(unread);
        let mut parent = rows[i].take().unwrap();
        for child_idx in buckets.remove(&i).unwrap_or_default() {
            let mut child = rows[child_idx].take().unwrap();
            for j in buckets.remove(&child_idx).unwrap_or_default() {
                child.children().push(rows[j].take().unwrap());
            }
            parent.children().push(child);
        }
        grouped.push(parent);
    }
    (grouped, counts)
}
