import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'

// Execute the shipped intro and filter code in the order used by the TD shell.
// No drawer or bank data is required for these UI state transitions.
function render(path = '/term-deposits/', hasDrawer = false) {
    const elements = new Map()
    const window = Object.assign(new EventTarget(), {
        location: new URL(path, 'https://www.australianrates.com'),
        setTimeout: callback => callback(),
        history: { replaceState(_state, _unused, url) { window.location = new URL(url, window.location) } },
    })
    const node = tag => Object.assign(new EventTarget(), {
        tagName: tag.toUpperCase(), value: '', options: [], classList: { toggle() {} },
        closest() { return null }, setAttribute(name, value) { this[name] = value },
        appendChild(child) {
            if (child.id) elements.set(child.id, child)
            if (child.tagName === 'OPTION') this.options.push(child)
        },
    })
    const root = { querySelector: s => s === '.market-terminal' ? {} : null,
        insertBefore(section) { elements.set('intro', section) } }
    const picks = ['3', '6', '12', '24'].map(months => ({
        getAttribute: () => months, setAttribute(name, value) { this[name] = value }, classList: { toggle() {} },
        closest() { return this },
    }))
    const document = {
        createElement: node,
        getElementById: id => id === 'ar-section-root' ? root : elements.get(id) || null,
        querySelectorAll: selector => selector === '[data-quick-term-months]' ? picks : [],
    }
    if (hasDrawer) elements.set('filter-term-months', node('select'))
    const original = elements.get('filter-term-months')
    for (const file of ['ar-section-config', 'ar-public-intro', 'ar-filters']) {
        const src = readFileSync(new URL('../../site/' + file + '.js', import.meta.url), 'utf8')
        runInNewContext(src, { window, document, URLSearchParams, CustomEvent, Event })
    }
    const filters = window.AR.filters
    filters.restoreUrlState()
    filters.bindInteractionListeners()
    filters.markFiltersApplied()
    function click(months) {
        const button = picks.find(p => p.getAttribute() === months)
        const event = new Event('click', { cancelable: true })
        const intro = elements.get('intro')
        intro.closest = () => button
        intro.dispatchEvent(event)
        filters.syncUrlState()
        return button['aria-pressed']
    }
    return { window, click, filters, original, picks, control: elements.get('filter-term-months') }
}

test('term picks share the chart query and URL without a filter drawer', () => {
    const page = render('/term-deposits/?term_months=6')
    assert.equal(page.filters.buildFilterParams().term_months, '6')
    assert.equal(page.picks[1]['aria-pressed'], 'true')
    assert.equal(page.click('12'), 'true')
    assert.equal(page.filters.buildFilterParams().term_months, '12')
    assert.equal(page.window.location.searchParams.get('term_months'), '12')
    assert.equal(page.filters.getStateSnapshot().dirty, true)
    assert.equal(page.click('12'), 'false')
    assert.equal(page.filters.buildFilterParams().term_months, undefined)
    assert.equal(page.window.location.searchParams.has('term_months'), false)
})

test('an unavailable term cannot clear an existing selection', () => {
    const page = render('/term-deposits/?term_months=6')
    page.control.options = page.control.options.filter(option => option.value !== '12')
    page.filters.refreshFilterUiState()
    assert.equal(page.picks[2].disabled, true)
    assert.equal(page.click('12'), 'false')
    assert.equal(page.filters.buildFilterParams().term_months, '6')
})

test('keep an existing selector and leave other product sections alone', () => {
    const page = render('/term-deposits/', true)
    assert.equal(page.control, page.original)
    assert.equal(render('/savings/').control, undefined)
    assert.equal(render('/').control, undefined)
})
