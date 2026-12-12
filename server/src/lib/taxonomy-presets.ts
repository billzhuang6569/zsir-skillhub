// One catalog for legacy public profiles and lazily seeded private/team scopes.
export const CATEGORY_LIST = [
  '协作与办公', '自动化与集成', '搜索与研究',
  '内容与创作', '开发与工程', '数据与分析', '其他',
] as const

export const SKILL_LABEL_CATALOG = [
  '代码开发', '代码审查', '调试排障', '测试验证', '版本管理', '发布部署',
  '信息检索', '网页浏览', '深度研究', '知识管理',
  '内容写作', '文档处理', '图像创作', '音视频处理', '演示文稿',
  '数据处理', '数据分析', '数据可视化', 'AI生成',
  '流程自动化', 'API集成', '命令行工具', '文件管理',
  '团队协作', '项目管理', '办公效率',
  'Agent工具', 'Skill管理', '环境配置', '安全合规', '通用工具',
] as const
