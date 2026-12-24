import { describe, expect, it } from "vitest";
import { buildActiveFilterSummary } from "../components/overview/OverviewEmptyState";

const HEALTH_MAP = {
  missing_init: "缺 AI Init",
  init_stale: "AI Init 需更新",
  missing_bg_isolation: "未配 bg:none",
  missing_codegraph: "缺 CodeGraph",
  stale_codegraph: "索引滞后",
  missing_git: "缺 Git",
  dirty_git: "Git 有未提交",
  missing_github: "未推 GitHub",
  unpushed_commits: "有未推送提交",
  needs_review: "待 Review",
  missing_path: "路径失效",
};

describe("buildActiveFilterSummary", () => {
  it("returns empty array when no filters are active", () => {
    expect(
      buildActiveFilterSummary({
        search: "   ",
        stageFilter: "all",
        starredOnly: false,
        attentionOnly: false,
        healthFilter: null,
        healthLabelMap: HEALTH_MAP,
        temperatureFilter: null,
        agentFilter: null,
        tagFilter: null,
      })
    ).toEqual([]);
  });

  it("collects every active filter including temperature and tag", () => {
    const items = buildActiveFilterSummary({
      search: "demo",
      stageFilter: "standby",
      starredOnly: true,
      attentionOnly: true,
      healthFilter: "dirty_git",
      healthLabelMap: HEALTH_MAP,
      temperatureFilter: "sleeping",
      agentFilter: "live",
      tagFilter: "urgent",
    });
    const labels = items.map((i) => i.label);
    expect(labels).toContain("关键词：“demo”");
    expect(labels).toContain("仅看收藏");
    expect(labels).toContain("阶段：待命");
    expect(labels).toContain("仅看需关注");
    expect(labels).toContain("健康：Git 有未提交");
    expect(labels).toContain("会话：有活跃会话");
    expect(labels).toContain("标签：#urgent");
    expect(labels.some((l) => l.startsWith("温冷："))).toBe(true);
  });
});
