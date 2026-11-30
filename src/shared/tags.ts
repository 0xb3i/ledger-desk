import { RULE_PRIORITY_RANK, type RulePriority, type Tag, type TagOverride, type TagRule } from './contracts';

const normalize = (value: string) => value.normalize('NFKC').replace(/\s+/gu, ' ').trim().toLowerCase();
/** 同一分类下的标签按 position 从上到下排列，前面的优先 */
export const byPosition = (a: Tag, b: Tag) => a.position - b.position || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * 二级标签：手动指定优先（账单仍属指定时的分类才生效）；否则只在账单当前一级分类下的标签里找：
 * 按「优先 > 常规 > 兜底」→「完全一致 > 包含」→「更长具体词 > 被包含短词」→「标签从上到下顺序」推导。
 * 前后端共用这一个匹配器，保证展示、筛选与统计一致。
 */
export function matchTag(transaction: { categoryId: string | null; description: string; counterparty: string; tagOverride?: TagOverride | null },
  tags: readonly Tag[], rules: readonly TagRule[]): Tag | null {
  if (!transaction.categoryId) return null;
  const scoped = tags.filter(tag => tag.categoryId === transaction.categoryId).sort(byPosition);
  if (!scoped.length) return null;
  const manual = transaction.tagOverride;
  if (manual && manual.categoryId === transaction.categoryId) {
    if (manual.tagId === null) return null;
    const tag = scoped.find(item => item.id === manual.tagId);
    if (tag) return tag;
  }
  return autoTag(transaction, scoped, rules);
}
/**
 * 只按关键词规则推导（忽略手动指定）：
 * 1. 规则等级：优先 (high) > 常规 (normal) > 兜底 (fallback)
 * 2. 匹配精度：完全一致 (exact) > 包含 (contains)
 * 3. 词项具体度：包含关系里更长的关键词压过被包含的短词
 * 4. 同级收口：按该分类下标签从上到下的顺序取最靠前的
 */
export function autoTag(transaction: { categoryId: string | null; description: string; counterparty: string }, tags: readonly Tag[], rules: readonly TagRule[]): Tag | null {
  if (!transaction.categoryId) return null;
  const scoped = tags.filter(tag => tag.categoryId === transaction.categoryId).sort(byPosition);
  if (!scoped.length) return null;
  const ids = new Set(scoped.map(tag => tag.id));
  const texts = [normalize(transaction.description), normalize(transaction.counterparty)];
  const hits = rules.flatMap(rule => {
    if (!ids.has(rule.tagId)) return [];
    const keyword = normalize(rule.keyword);
    if (!keyword.length) return [];
    const matched = texts.some(text => rule.matchType === 'exact' ? text === keyword : text.includes(keyword));
    return matched ? [{ tagId: rule.tagId, keyword, matchType: rule.matchType, priority: (rule.priority ?? 'normal') as RulePriority }] : [];
  });
  if (!hits.length) return null;
  const maxRank = Math.max(...hits.map(hit => RULE_PRIORITY_RANK[hit.priority]));
  const tiered = hits.filter(hit => RULE_PRIORITY_RANK[hit.priority] === maxRank);
  const exacts = tiered.filter(hit => hit.matchType === 'exact');
  const byMatchType = exacts.length ? exacts : tiered;
  const specific = byMatchType.filter(hit => !byMatchType.some(other => other.keyword.length > hit.keyword.length && other.keyword.includes(hit.keyword)));
  return scoped.find(tag => specific.some(hit => hit.tagId === tag.id)) ?? null;
}
