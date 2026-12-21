// Trigram MATCH needs at least one three-code-point term.
export function isShortSearch(query: string) {
  const trimmed = query.trim();
  return !!trimmed && trimmed.split(/\s+/u).slice(0, 5).every(term => Array.from(term).length < 3);
}

export function searchHint(short: boolean, deep: boolean, truncated: boolean) {
  if (short && !deep) return "输入满 3 字自动搜正文";
  if (truncated) return "已优先展示近期命中";
  return deep ? "检索范围为近期正文" : "";
}
