/** Frozen skills.scoped-taxonomy.v1 wire contract. Never part of a Skill profile/package. */
export type TaxonomyOrigin = 'preset' | 'manual' | 'ai'
export type ClassificationSource = 'ai' | 'manual'
export type ClassificationStatus = 'pending' | 'processing' | 'ready' | 'failed' | 'waiting_dependency' | 'parked'
export type TaxonomyCategoryDto = { id: string; name: string; position: number; presetKey: string | null; origin: 'preset' | 'manual' }
export type TaxonomyTagDto = { id: string; name: string; position: number; presetKey: string | null; origin: TaxonomyOrigin }
export type TaxonomyDefinitionDto = {
  scopeId: string; ownerType: 'user' | 'team'; ownerId: string; taxonomyVersion: number; catalogRevision: number
  allowAiNewTags: boolean; aiConfigured: boolean; categories: TaxonomyCategoryDto[]; tags: TaxonomyTagDto[]; updatedAt: string
}
export type ClassificationCategoryRef = { id: string | null; name: string; retired: boolean; presetKey: string | null }
export type ClassificationTagRef = { id: string; name: string; presetKey: string | null }
export type SkillClassificationDto = {
  scopeId: string; ownerType: 'user' | 'team'; entryId?: string; teamId?: string; skillId?: string
  category: ClassificationCategoryRef | null; tags: ClassificationTagRef[]; categorySource: ClassificationSource; tagsSource: ClassificationSource
  status: ClassificationStatus; appliedTaxonomyVersion: number; targetTaxonomyVersion: number; manualRevision: number; resultRevision: number; lastError: string | null; updatedAt: string
}
export type TaxonomyPatchOperation =
  | { type: 'createCategory'; id?: string; name: string; position?: number }
  | { type: 'renameCategory'; id: string; name: string }
  | { type: 'retireCategory'; id: string }
  | { type: 'reorderCategories'; orderedIds: string[] }
  | { type: 'createTag'; id?: string; name: string }
  | { type: 'renameTag'; id: string; name: string }
  | { type: 'retireTag'; id: string }
  | { type: 'setAllowAiNewTags'; value: boolean }
export type TaxonomyPatchRequest = { baseCatalogRevision: number; mutationId?: string; operations: TaxonomyPatchOperation[] }
export type ClassificationPatchRequest = {
  baseManualRevision: number; baseResultRevision: number
  category?: { mode: 'manual'; id: string } | { mode: 'auto' }
  tags?: { mode: 'manual'; ids: string[] } | { mode: 'auto' }
}
export const SCOPED_TAXONOMY = 'skills.scoped-taxonomy.v1'
export const UNCLASSIFIED = '__unclassified__'
export function taxonomyName(value: string): string { return value.normalize('NFC').trim().replace(/\s+/gu, ' ') }
export function taxonomyNameKey(value: string): string { return taxonomyName(value).toLocaleLowerCase('en-US') }
export function validTaxonomyName(value: string): boolean { const name = taxonomyName(value); return Array.from(name).length >= 1 && Array.from(name).length <= 32 && !/[\u0000-\u001f\u007f]/u.test(name) }
export function classificationPending(value: SkillClassificationDto | null | undefined): boolean { return value?.status === 'pending' || value?.status === 'processing' }
/** Server presetKey is the stable Chinese catalog key; custom names remain verbatim. */
const PRESET_EN: Record<string, string> = {
  '协作与办公': 'Office & Collaboration', '自动化与集成': 'Automation & Integration', '搜索与研究': 'Search & Research',
  '内容与创作': 'Content & Creation', '开发与工程': 'Development & Engineering', '数据与分析': 'Data & Analytics', '其他': 'Other',
  '代码开发': 'Code Development', '代码审查': 'Code Review', '调试排障': 'Debugging', '测试验证': 'Testing', '版本管理': 'Version Control', '发布部署': 'Release & Deployment',
  '信息检索': 'Information Retrieval', '网页浏览': 'Web Browsing', '深度研究': 'Deep Research', '知识管理': 'Knowledge Management',
  '内容写作': 'Content Writing', '文档处理': 'Document Processing', '图像创作': 'Image Creation', '音视频处理': 'Audio & Video', '演示文稿': 'Presentations',
  '数据处理': 'Data Processing', '数据分析': 'Data Analysis', '数据可视化': 'Data Visualization', 'AI生成': 'AI Generation',
  '流程自动化': 'Workflow Automation', 'API集成': 'API Integration', '命令行工具': 'Command-line Tools', '文件管理': 'File Management',
  '团队协作': 'Team Collaboration', '项目管理': 'Project Management', '办公效率': 'Office Productivity',
  'Agent工具': 'Agent Tools', 'Skill管理': 'Skill Management', '环境配置': 'Environment Setup', '安全合规': 'Security & Compliance', '通用工具': 'General Tools',
}
export function taxonomyLabel(item: { name: string; presetKey?: string | null }, language: 'en' | 'zh-CN'): string {
  return language === 'en' && item.presetKey && item.name === item.presetKey ? PRESET_EN[item.presetKey] ?? item.name : item.name
}
/** Explicit whitelist: diagnostic errors and future server fields never enter display cache. */
export function displayClassification(value: SkillClassificationDto): SkillClassificationDto {
  return { scopeId: value.scopeId, ownerType: value.ownerType, entryId: value.entryId, teamId: value.teamId, skillId: value.skillId,
    category: value.category ? { id: value.category.id, name: value.category.name, retired: value.category.retired, presetKey: value.category.presetKey } : null,
    tags: value.tags.map(tag => ({ id: tag.id, name: tag.name, presetKey: tag.presetKey })), categorySource: value.categorySource, tagsSource: value.tagsSource,
    status: value.status, appliedTaxonomyVersion: value.appliedTaxonomyVersion, targetTaxonomyVersion: value.targetTaxonomyVersion,
    manualRevision: value.manualRevision, resultRevision: value.resultRevision, lastError: null, updatedAt: value.updatedAt }
}
export function taxonomyCacheKey(spaceId: string, userId: string, teamId?: string): string { return `skillhub.taxonomy.v1:${JSON.stringify([spaceId, userId, teamId ?? 'personal'])}` }
export function displayTaxonomy(value: TaxonomyDefinitionDto): TaxonomyDefinitionDto {
  return { scopeId: value.scopeId, ownerType: value.ownerType, ownerId: value.ownerId, taxonomyVersion: value.taxonomyVersion, catalogRevision: value.catalogRevision,
    allowAiNewTags: value.allowAiNewTags, aiConfigured: value.aiConfigured, updatedAt: value.updatedAt,
    categories: value.categories.map(item => ({ id: item.id, name: item.name, position: item.position, presetKey: item.presetKey, origin: item.origin })),
    tags: value.tags.map(item => ({ id: item.id, name: item.name, position: item.position, presetKey: item.presetKey, origin: item.origin })) }
}
function record(value: unknown): value is Record<string, unknown> { return Boolean(value && typeof value === 'object' && !Array.isArray(value)) }
export function isTaxonomy(value: unknown): value is TaxonomyDefinitionDto {
  return record(value) && typeof value.scopeId === 'string' && ['user', 'team'].includes(String(value.ownerType)) && typeof value.ownerId === 'string'
    && typeof value.catalogRevision === 'number' && typeof value.taxonomyVersion === 'number' && typeof value.allowAiNewTags === 'boolean' && typeof value.aiConfigured === 'boolean' && typeof value.updatedAt === 'string'
    && [value.categories, value.tags].every(items => Array.isArray(items) && items.every(item => record(item) && typeof item.id === 'string' && typeof item.name === 'string' && typeof item.position === 'number' && (item.presetKey === null || typeof item.presetKey === 'string') && ['preset', 'manual', 'ai'].includes(String(item.origin))))
}
export function isClassification(value: unknown): value is SkillClassificationDto {
  return record(value) && typeof value.scopeId === 'string' && ['user', 'team'].includes(String(value.ownerType))
    && (value.category === null || record(value.category) && (value.category.id === null || typeof value.category.id === 'string') && typeof value.category.name === 'string' && typeof value.category.retired === 'boolean')
    && Array.isArray(value.tags) && value.tags.every(tag => record(tag) && typeof tag.id === 'string' && typeof tag.name === 'string')
    && ['ai', 'manual'].includes(String(value.categorySource)) && ['ai', 'manual'].includes(String(value.tagsSource))
    && ['pending', 'processing', 'ready', 'failed', 'waiting_dependency', 'parked'].includes(String(value.status))
    && ['manualRevision', 'resultRevision', 'appliedTaxonomyVersion', 'targetTaxonomyVersion'].every(key => typeof value[key] === 'number') && typeof value.updatedAt === 'string'
}
