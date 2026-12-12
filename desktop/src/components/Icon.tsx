import type { CSSProperties } from 'react'
import {
  Activity, ArrowDown, ArrowDownLeft, ArrowDownToLine, ArrowLeft, ArrowRight, ArrowUp, ArrowUpDown, ArrowUpRight,
  AtSign, BadgeCheck, Ban, Bell, Bot, Box, Bug, Calendar, Camera, Check, ChevronDown, ChevronLeft, ChevronRight,
  ChevronUp, CircleAlert, CircleCheck, CircleMinus, CircleX, Clock, Cloud, Code, Command, Compass, Copy, CopyPlus,
  CornerDownLeft, Cpu, Download, Ellipsis, ExternalLink, Eye, FileText, Flame, Folder, Funnel, GitBranch, GitCompare,
  Globe, HardDrive, Hash, Heart, History, Home, Image, Inbox, Info, Key, KeyRound, Keyboard, Laptop, Layers,
  LayoutGrid, Link, Link2, List, LoaderCircle, Lock, LockOpen, LogIn, LogOut, Map as MapIcon, MessageCircle,
  MessageSquare, Monitor, MonitorDown, Moon, Package, Palette, PanelLeft, PenLine, Pencil, Play, Plus, Power, PowerOff, RefreshCw,
  RotateCcw, RotateCcwClock, RotateCw, Search, Send, Server, Settings, Share2, Shield, ShieldAlert, ShieldCheck,
  ShoppingBag, SlidersHorizontal, Sparkle, Sparkles, SquareCheck, Star, Store, Sun, Tag, Terminal, Trash, Trash2,
  TrendingUp, TriangleAlert, Type, Unlink2, Upload, User, UserPlus, UserRound, Users, UsersRound, Wrench, X, Zap,
  type LucideIcon,
} from 'lucide-react'

type LegacyIconName = never

export type IconName =
  | 'search' | 'bell' | 'user' | 'gear' | 'box' | 'team' | 'market' | 'plus' | 'upload' | 'refresh-cw'
  | 'chev' | 'check' | 'x' | 'warn' | 'wrench' | 'refresh' | 'left' | 'folder'
  | 'server' | 'shield' | 'clock' | 'send' | 'link' | 'key' | 'import' | 'more'
  | 'info' | 'msg' | 'share' | 'hist' | 'term' | 'doc' | 'image' | 'copy' | 'spark' | 'eye' | 'skills' | 'trash'
  | 'grid' | 'list' | 'cloud' | 'camera' | 'copy-plus' | 'circle-minus'
  | 'star' | 'badge-check' | 'flame' | 'sparkles' | 'key-round' | 'trending-up' | 'users-round' | 'download'
  | 'right' | 'arrow-right' | 'user-round' | 'package' | 'calendar' | 'tag'
  | 'lock' | 'unlock' | 'shield-check' | 'monitor-down' | 'zap' | 'bot' | 'layout-grid'
  | 'laptop' | 'circle-alert' | 'funnel' | 'sun' | 'moon' | 'monitor' | 'type' | 'code' | 'inbox' | 'at-sign'
  | 'log-out' | 'external-link' | 'sliders' | 'shield-alert' | 'user-plus' | 'circle-x' | 'ban' | 'pencil' | 'activity'
  | 'shared-skills'
  // Design System v2 canonical Lucide icon names (docs/design-system/icons.js)
  | 'home' | 'layers' | 'users' | 'store' | 'settings' | 'file-text' | 'hash'
  | 'chevron-up' | 'chevron-down' | 'chevron-right' | 'chevron-left'
  | 'arrow-up' | 'arrow-down' | 'arrow-left' | 'arrow-up-down' | 'arrow-up-right' | 'arrow-down-left'
  | 'git-compare' | 'share-2' | 'message-square' | 'terminal' | 'history' | 'trash-2' | 'globe'
  | 'alert-circle' | 'check-circle' | 'x-circle' | 'palette' | 'link-2' | 'unlink-2' | 'rotate-ccw' | 'compass'
  | 'hard-drive' | 'cpu' | 'command' | 'keyboard' | 'loader-2' | 'corner-down-left' | 'sliders-horizontal'
  | 'panel-left' | 'edit-3' | 'log-in' | 'bug' | 'heart' | 'check-square' | 'play' | 'git-branch'
  | 'more-horizontal' | 'map' | 'power' | 'power-off'

/** Name → Lucide component. 100% Lucide-backed; missing entries fail `tsc`. */
export const LUCIDE_ICONS: Record<IconName, LucideIcon> = {
  power: Power,
  'power-off': PowerOff,
  search: Search,
  upload: Upload,
  'refresh-cw': RefreshCw,
  bell: Bell,
  user: User,
  gear: Settings,
  settings: Settings,
  box: Box,
  team: Users,
  users: Users,
  market: ShoppingBag,
  store: Store,
  plus: Plus,
  chev: ChevronDown,
  'chevron-down': ChevronDown,
  'chevron-up': ChevronUp,
  'chevron-right': ChevronRight,
  'chevron-left': ChevronLeft,
  check: Check,
  x: X,
  warn: TriangleAlert,
  wrench: Wrench,
  refresh: RotateCw,
  left: ChevronLeft,
  folder: Folder,
  server: Server,
  shield: Shield,
  clock: Clock,
  send: Send,
  link: Link,
  'link-2': Link2,
  'unlink-2': Unlink2,
  key: Key,
  import: ArrowDownToLine,
  more: Ellipsis,
  'more-horizontal': Ellipsis,
  info: Info,
  msg: MessageCircle,
  'message-square': MessageSquare,
  share: Share2,
  'share-2': Share2,
  hist: RotateCcwClock,
  history: History,
  term: Terminal,
  terminal: Terminal,
  doc: FileText,
  'file-text': FileText,
  image: Image,
  copy: Copy,
  'copy-plus': CopyPlus,
  'circle-minus': CircleMinus,
  spark: Sparkle,
  eye: Eye,
  skills: Layers,
  layers: Layers,
  home: Home,
  trash: Trash,
  'trash-2': Trash2,
  grid: LayoutGrid,
  list: List,
  cloud: Cloud,
  camera: Camera,
  star: Star,
  'badge-check': BadgeCheck,
  flame: Flame,
  sparkles: Sparkles,
  'key-round': KeyRound,
  'trending-up': TrendingUp,
  'users-round': UsersRound,
  download: Download,
  right: ChevronRight,
  'arrow-right': ArrowRight,
  'arrow-left': ArrowLeft,
  'arrow-up': ArrowUp,
  'arrow-down': ArrowDown,
  'arrow-up-down': ArrowUpDown,
  'arrow-up-right': ArrowUpRight,
  'arrow-down-left': ArrowDownLeft,
  'user-round': UserRound,
  package: Package,
  calendar: Calendar,
  tag: Tag,
  lock: Lock,
  unlock: LockOpen,
  'shield-check': ShieldCheck,
  'monitor-down': MonitorDown,
  zap: Zap,
  bot: Bot,
  'layout-grid': LayoutGrid,
  laptop: Laptop,
  'circle-alert': CircleAlert,
  'alert-circle': CircleAlert,
  'check-circle': CircleCheck,
  'x-circle': CircleX,
  funnel: Funnel,
  sun: Sun,
  moon: Moon,
  monitor: Monitor,
  type: Type,
  code: Code,
  inbox: Inbox,
  'at-sign': AtSign,
  'log-in': LogIn,
  'log-out': LogOut,
  'external-link': ExternalLink,
  sliders: SlidersHorizontal,
  'sliders-horizontal': SlidersHorizontal,
  'shield-alert': ShieldAlert,
  'user-plus': UserPlus,
  'circle-x': CircleX,
  ban: Ban,
  pencil: Pencil,
  'edit-3': PenLine,
  activity: Activity,
  'shared-skills': Users,
  hash: Hash,
  'git-compare': GitCompare,
  'git-branch': GitBranch,
  globe: Globe,
  palette: Palette,
  'rotate-ccw': RotateCcw,
  compass: Compass,
  'hard-drive': HardDrive,
  cpu: Cpu,
  command: Command,
  keyboard: Keyboard,
  'loader-2': LoaderCircle,
  'corner-down-left': CornerDownLeft,
  'panel-left': PanelLeft,
  bug: Bug,
  heart: Heart,
  'check-square': SquareCheck,
  play: Play,
  map: MapIcon,
}

/** Zero custom hand-drawn paths in Design System v2 — 100% Lucide. */
export const LEGACY_PATHS: Record<LegacyIconName, string> = {}

/** Design system v2: uniform 24px grid, stroke 1.75, round caps/joins, currentColor. */
export const DEFAULT_ICON_STROKE_WIDTH = 1.75

type IconProps = {
  name: IconName
  size?: number
  className?: string
  style?: CSSProperties
  strokeWidth?: number
}

export function Icon({ name, size = 16, className, style, strokeWidth = DEFAULT_ICON_STROKE_WIDTH }: IconProps) {
  const LucideComponent = LUCIDE_ICONS[name] ?? Box
  return <LucideComponent size={size} strokeWidth={strokeWidth} className={className} style={style} aria-hidden="true" />
}
