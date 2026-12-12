import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from './helpers/english-ui-source.ts'
import { descriptionOverflows } from '../src/lib/description-overflow.ts'

const sheet = readFileSync(new URL('../src/components/SkillDetailSheet.tsx', import.meta.url), 'utf8')
const css = readFileSync(new URL('../src/components/SkillDetailSheet.css', import.meta.url), 'utf8')

test('description overflow uses rendered heights, including an exact three-line fit', () => {
  assert.equal(descriptionOverflows({ scrollHeight: 0, clientHeight: 0 }), false)
  assert.equal(descriptionOverflows({ scrollHeight: 20, clientHeight: 20 }), false)
  assert.equal(descriptionOverflows({ scrollHeight: 60, clientHeight: 60 }), false)
  assert.equal(descriptionOverflows({ scrollHeight: 61, clientHeight: 60 }), true)
  assert.equal(descriptionOverflows({ scrollHeight: 2000, clientHeight: 60 }), true)
})

test('long descriptions offer an inline More/Less toggle and short descriptions are expanded', () => {
  assert.match(sheet, /heroLongDesc = Boolean\(skill\.description && skill\.description\.length > 78\)/)
  assert.match(sheet, /!heroLongDesc \|\| descriptionExpanded/)
  assert.match(sheet, /heroLongDesc && \([\s\S]*?<button type="button" className="insp-more-btn"/)
  assert.match(css, /\.insp-hero-desc\s*\{[^}]*-webkit-line-clamp: 2;[^}]*overflow: hidden;/)
  assert.match(css, /\.insp-hero-desc\.expanded\s*\{[^}]*-webkit-line-clamp: unset;[^}]*overflow: visible;/)
  assert.match(css, /\.insp-more-btn\s*\{[^}]*cursor: pointer;/)
})

test('inline description toggle updates aria-expanded and modal focus-trap remains intact', () => {
  assert.match(sheet, /aria-expanded=\{descriptionExpanded\}/)
  assert.match(sheet, /descriptionExpanded \? 'Less' : 'More'/)
  assert.match(sheet, /descriptionOpen && <FocusTrapDialog[^>]*onEscape=\{\(\) => setDescriptionOpen\(false\)\}/)
  assert.match(sheet, /className="modal-card sh-description-modal"/)
  const dialog = readFileSync(new URL('../src/components/FocusTrapDialog.tsx', import.meta.url), 'utf8')
  assert.match(dialog, /restoreFocus\.focus\(\{ preventScroll: true \}\)/)
  assert.match(dialog, /isTopmostDialog\(dialog\)/)
})

test('managed and unmanaged previews remember expansion per skill', () => {
  const local = readFileSync(new URL('../src/components/LocalSkillPreviewPanel.tsx', import.meta.url), 'utf8')
  assert.match(sheet, /expandedDescriptions\.has\(skillId\)/)
  assert.match(local, /skill\.description\.length > 78/)
  assert.match(local, /expandedDescriptions\.has\(skill\.id\)/)
})
