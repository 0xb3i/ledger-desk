-- 引入三级关键词生效等级：high（优先/特例覆盖）> normal（常规/商户品类，默认）> fallback（兜底/综合平台与支付渠道）。
-- 同级内再按「完全一致 > 包含」「更长具体词 > 被包含短词」决定，彻底避免综合平台词压过或冲突于具体商户词。
ALTER TABLE category_rules ADD COLUMN priority TEXT NOT NULL DEFAULT 'normal'
  CHECK(priority IN ('high','normal','fallback'));

ALTER TABLE tag_rules ADD COLUMN priority TEXT NOT NULL DEFAULT 'normal'
  CHECK(priority IN ('high','normal','fallback'));

-- 将内置的综合外卖平台、支付渠道与综合网购平台二级标签词标为兜底，具体商户/品类词（及用户新建标签）默认常规即可自然胜出。
UPDATE tag_rules SET priority = 'fallback'
WHERE id IN (
  'food:takeout:jd', 'food:takeout:meituan', 'food:takeout:taobao-flash',
  'takeout:eleme', 'takeout:meituan-app', 'takeout:meituan-merchant', 'takeout:meituan-unionpay', 'takeout:rajax',
  'food:dine-in:1', 'food:dine-in:2', 'food:dine-in:3', 'food:dine-in:4', 'food:dine-in:5',
  'shopping:online:1', 'shopping:online:2', 'shopping:online:3', 'shopping:online:4',
  'shopping:online:5', 'shopping:online:6', 'shopping:online:7', 'shopping:online:8'
);
