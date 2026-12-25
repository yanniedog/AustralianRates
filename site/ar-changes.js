(function () {
    'use strict';

    var DATASETS = {
        home_loans: { label: 'Home loans', path: '/api/home-loan-rates/changes' },
        savings: { label: 'Savings', path: '/api/savings-rates/changes' },
        term_deposits: { label: 'Term deposits', path: '/api/term-deposit-rates/changes' },
    };

    var ROW_LIMIT = 1000;
    var DATASET_TIMEOUT_MS = 12000;
    var RBA_TIMEOUT_MS = 4000;
    var loadGeneration = 0;

    function bodyAttr(name, fallback) {
        var body = document.body;
        if (!body) return fallback;
        var value = body.getAttribute(name);
        return value == null || value === '' ? fallback : value;
    }

    function shortBank(name) {
        var brand = window.AR && window.AR.bankBrand;
        if (brand && typeof brand.shortLabel === 'function') {
            return brand.shortLabel(name || '') || String(name || '');
        }
        return String(name || '');
    }

    function fmtRate(value) {
        if (value == null || value === '') return '—';
        var n = Number(value);
        if (!Number.isFinite(n)) return '—';
        return n.toFixed(2) + '%';
    }

    function fmtBps(value) {
        if (value == null || value === '') return '—';
        var n = Number(value);
        if (!Number.isFinite(n)) return '—';
        var rounded = Math.round(n * 10) / 10;
        var sign = rounded > 0 ? '+' : '';
        return sign + String(rounded);
    }

    function ymd(value) {
        var s = String(value == null ? '' : value).trim();
        if (!s) return '—';
        return s.length >= 10 ? s.slice(0, 10) : s;
    }

    function melbourneYmd(date) {
        try {
            return new Intl.DateTimeFormat('en-CA', {
                timeZone: 'Australia/Melbourne',
                year: 'numeric',
                month: '2-digit',
                day: '2-digit',
            }).format(date || new Date());
        } catch (_err) {
            return ymd((date || new Date()).toISOString());
        }
    }

    function addDaysYmd(isoDate, days) {
        var date = new Date(String(isoDate) + 'T00:00:00.000Z');
        date.setUTCDate(date.getUTCDate() + days);
        return date.toISOString().slice(0, 10);
    }

    function localWindowStart(windowDays) {
        return addDaysYmd(melbourneYmd(new Date()), -(windowDays - 1));
    }

    function origin() {
        return window.location.origin || 'https://www.australianrates.com';
    }

    function changesUrl(apiPath, windowDays, windowStart) {
        var url = new URL(apiPath, origin());
        url.searchParams.set('window_days', String(windowDays));
        url.searchParams.set('window_start', String(windowStart));
        url.searchParams.set('limit', String(ROW_LIMIT));
        url.searchParams.set('offset', '0');
        return url.toString();
    }

    function rbaUrl() {
        return new URL('/api/home-loan-rates/rba/history', origin()).toString();
    }

    class RequestFailure extends Error {
        constructor(reason) {
            super(reason);
            this.reason = reason;
        }
    }

    async function requestJson(url, controller) {
        var response;
        try {
            response = await fetch(url, { cache: 'default', credentials: 'omit', signal: controller.signal });
        } catch (_err) {
            throw new RequestFailure('network');
        }
        if (!response.ok) throw new RequestFailure('http');
        try {
            return await response.json();
        } catch (_err) {
            throw new RequestFailure('invalid-response');
        }
    }

    async function fetchJson(url, timeoutMs) {
        // Never start a request in a browser where the entire read cannot be cancelled.
        if (typeof AbortController !== 'function' || typeof fetch !== 'function') {
            throw new RequestFailure('unsupported-cancellation');
        }
        var controller = new AbortController();
        var timer;
        var deadline = new Promise(function (_resolve, reject) {
            timer = setTimeout(function () {
                reject(new RequestFailure('timeout'));
                controller.abort();
            }, timeoutMs);
        });
        try {
            return await Promise.race([requestJson(url, controller), deadline]);
        } finally {
            clearTimeout(timer);
        }
    }

    function hasInterestMove(row) {
        if (row == null) return false;
        if (row.previous_rate == null || row.new_rate == null) return false;
        var prev = Number(row.previous_rate);
        var next = Number(row.new_rate);
        if (!Number.isFinite(prev) || !Number.isFinite(next)) return false;
        return prev !== next;
    }

    function isRequestedObservation(row, windowStart, windowEnd) {
        var observed = row && row.collection_date;
        if (typeof observed !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(observed)) return false;
        var date = new Date(observed + 'T00:00:00.000Z');
        if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== observed) return false;
        return observed >= windowStart && observed <= windowEnd;
    }

    function normalizeRows(payload, datasetKey, windowStart, windowEnd) {
        var rows = Array.isArray(payload && payload.rows) ? payload.rows : [];
        // Preserve genuine movements whose observation dates can be assigned to
        // the requested window; undated/out-of-window rows cannot be claimed here.
        return rows.filter(function (row) {
            return hasInterestMove(row) && isRequestedObservation(row, windowStart, windowEnd);
        }).map(function (row) {
            return {
                dataset: datasetKey,
                collection_date: row.collection_date,
                previous_collection_date: row.previous_collection_date,
                bank_name: row.bank_name,
                product_name: row.product_name,
                previous_rate: row.previous_rate,
                new_rate: row.new_rate,
                delta_bps: row.delta_bps,
            };
        });
    }

    function summarize(rows) {
        var lenders = Object.create(null);
        var up = 0;
        var down = 0;
        rows.forEach(function (row) {
            var bank = String(row.bank_name || '').trim();
            if (bank) lenders[bank] = true;
            var delta = Number(row.delta_bps);
            if (!Number.isFinite(delta) || delta === 0) return;
            if (delta > 0) up += 1;
            else down += 1;
        });
        return {
            total: rows.length,
            lenders: Object.keys(lenders).length,
            up: up,
            down: down,
        };
    }

    function setText(id, text) {
        var el = document.getElementById(id);
        if (el) el.textContent = text;
    }

    function renderSummary(stats, windowStart, windowDays, incomplete) {
        var shown = incomplete ? ' shown' : '';
        setText('changes-stat-total', String(stats.total) + shown);
        setText('changes-stat-lenders', String(stats.lenders) + shown);
        setText('changes-stat-updown', stats.up + ' / ' + stats.down + shown);
        setText(
            'changes-window-label',
            ymd(windowStart) + ' → ' + addDaysYmd(windowStart, windowDays - 1) + ' · ' + String(windowDays) + 'd · observed Δ'
        );
    }

    function clearTbody(tbody) {
        while (tbody.firstChild) tbody.removeChild(tbody.firstChild);
    }

    function appendCell(tr, text, className) {
        var td = document.createElement('td');
        if (className) td.className = className;
        td.textContent = text;
        tr.appendChild(td);
    }

    function renderRows(rows, emptyMessage) {
        var tbody = document.getElementById('changes-tbody');
        if (!tbody) return;
        clearTbody(tbody);
        if (!rows.length) {
            var empty = document.createElement('tr');
            var td = document.createElement('td');
            td.colSpan = 6;
            td.className = 'changes-empty';
            td.textContent = emptyMessage;
            empty.appendChild(td);
            tbody.appendChild(empty);
            return;
        }
        rows.forEach(function (row) {
            var tr = document.createElement('tr');
            var delta = Number(row.delta_bps);
            var bpClass = !Number.isFinite(delta) || delta === 0
                ? ''
                : (delta > 0 ? 'changes-bp-up' : 'changes-bp-down');
            var datasetLabel = DATASETS[row.dataset] ? DATASETS[row.dataset].label : String(row.dataset || '');
            appendCell(tr, ymd(row.collection_date));
            appendCell(tr, shortBank(row.bank_name));
            appendCell(tr, row.product_name || '—');
            appendCell(tr, fmtRate(row.previous_rate) + ' → ' + fmtRate(row.new_rate));
            appendCell(tr, fmtBps(row.delta_bps), bpClass);
            appendCell(tr, datasetLabel);
            tbody.appendChild(tr);
        });
    }

    function renderLoadError() {
        setText('changes-stat-total', '-');
        setText('changes-stat-lenders', '-');
        setText('changes-stat-updown', '-');
        setText('changes-window-label', 'Unavailable');
        renderRows([], 'Failed to load moves for the selected datasets.');
    }

    function renderLoading() {
        setText('changes-stat-total', '…');
        setText('changes-stat-lenders', '…');
        setText('changes-stat-updown', '…');
        setText('changes-stat-rba', '…');
        setText('changes-window-label', 'Loading selected datasets…');
        renderRows([], 'Loading moves…');
    }

    function latestRba(rows) {
        if (!Array.isArray(rows) || !rows.length) return null;
        var best = null;
        rows.forEach(function (row) {
            var date = ymd(row.effective_date || row.collection_date || row.date);
            var rate = Number(row.cash_rate != null ? row.cash_rate : row.rate);
            if (!Number.isFinite(rate) || date === '—') return;
            if (!best || date > best.date) best = { date: date, rate: rate };
        });
        return best;
    }

    function selectedDatasets(key) {
        if (key === 'all') return Object.keys(DATASETS);
        return DATASETS[key] ? [key] : ['home_loans'];
    }

    function readWindowDays() {
        var select = document.getElementById('changes-window');
        var fromUi = select ? Number(select.value) : NaN;
        if (Number.isFinite(fromUi) && fromUi > 0) return Math.min(365, Math.floor(fromUi));
        var fromBody = Number(bodyAttr('data-ar-changes-window-days', '7'));
        return Number.isFinite(fromBody) && fromBody > 0 ? Math.min(365, Math.floor(fromBody)) : 7;
    }

    function readDataset() {
        var select = document.getElementById('changes-dataset');
        return select ? String(select.value || 'home_loans') : 'home_loans';
    }

    function validateDataset(payload) {
        // The deployed legacy response may omit window_start. Preserve real
        // returned rows, but record window verification separately. A malformed
        // result envelope is unavailable, never a successful category with zero.
        if (!payload || payload.ok !== true || !Array.isArray(payload.rows)
            || !Number.isSafeInteger(payload.count) || payload.count !== payload.rows.length
            || !Number.isSafeInteger(payload.total) || payload.total < payload.rows.length) {
            throw new RequestFailure('invalid-response');
        }
        return payload;
    }

    function logFailure(key, error) {
        var reasons = ['timeout', 'http', 'network', 'invalid-response', 'unsupported-cancellation'];
        var reason = error instanceof RequestFailure && reasons.indexOf(error.reason) !== -1
            ? error.reason : 'unexpected';
        if (typeof console !== 'undefined' && console.warn) {
            console.warn('ar-changes unavailable', key, reason);
        }
        return reason;
    }

    function fetchDataset(key, windowDays, windowStart) {
        return fetchJson(changesUrl(DATASETS[key].path, windowDays, windowStart), DATASET_TIMEOUT_MS).then(function (payload) {
            return { key: key, ok: true, payload: validateDataset(payload) };
        }).catch(function (err) {
            return { key: key, ok: false, payload: null, reason: logFailure(key, err) };
        });
    }

    function renderRbaIndependent(generation) {
        fetchJson(rbaUrl(), RBA_TIMEOUT_MS).then(function (payload) {
            if (generation !== loadGeneration) return;
            var rba = latestRba(payload && payload.rows);
            setText('changes-stat-rba', rba ? (rba.rate.toFixed(2) + '% · ' + rba.date) : '-');
        }).catch(function (err) {
            logFailure('rba', err);
            if (generation === loadGeneration) setText('changes-stat-rba', '-');
        });
    }

    function aggregateResults(results, fallbackStart, windowDays) {
        var windowEnd = addDaysYmd(fallbackStart, windowDays - 1);
        var rows = [];
        var categories = [];
        results.forEach(function (item) {
            if (!item.ok) {
                categories.push({ key: item.key, state: 'unavailable' });
                return;
            }
            var payload = item.payload;
            var part = normalizeRows(payload, item.key, fallbackStart, windowEnd);
            var inconsistentDates = payload.rows.some(function (row) {
                return hasInterestMove(row) && !isRequestedObservation(row, fallbackStart, windowEnd);
            });
            // Compare the API total to raw returned rows, not the interest-only
            // display filter. Filtered rows alone do not establish a row cap.
            categories.push({
                key: item.key,
                state: payload.total > payload.rows.length ? 'capped' : 'available',
                // Both response metadata fields must affirm the exact request.
                // Legacy or mismatched explicit-start responses remain unverified.
                windowVerified: payload.window_start === fallbackStart
                    && payload.window_days === windowDays && !inconsistentDates,
                returned: payload.rows.length,
                reported: payload.total,
            });
            rows = rows.concat(part);
        });
        rows.sort(function (a, b) {
            var da = ymd(a.collection_date);
            var db = ymd(b.collection_date);
            if (da === db) {
                return (Number(b.delta_bps) || 0) - (Number(a.delta_bps) || 0);
            }
            return da < db ? 1 : -1;
        });
        return { rows: rows, windowStart: fallbackStart, categories: categories };
    }

    function labels(categories) {
        return categories.map(function (item) { return DATASETS[item.key].label; }).join(', ');
    }

    function setNotice(element, message) {
        if (!element) return;
        element.hidden = !message;
        element.textContent = message;
    }

    function applyCapNotice(cap, capped) {
        var detail = capped.map(function (item) {
            return DATASETS[item.key].label + ': ' + item.returned + ' of ' + item.reported + ' API-reported rows'
                + (item.windowVerified ? '' : ' (reported total may include a wider window)');
        });
        setNotice(cap, detail.length
            ? 'Row limit: ' + detail.join('; ') + '. Requested up to ' + ROW_LIMIT + ' rows per dataset. Counts reflect displayed moves.'
            : '');
    }

    function applyAvailabilityNotice(notice, unavailable, windowUnverified) {
        var messages = [];
        if (unavailable.length) {
            messages.push('Unavailable datasets: ' + labels(unavailable) + '. Results for these datasets are unknown, not zero.');
        }
        if (windowUnverified.length) {
            messages.push('Requested window not verified: ' + labels(windowUnverified)
                + '. Showing in-window returned moves only; full coverage is unknown.');
        }
        setNotice(notice, messages.join(' '));
    }

    function emptyMessage(unavailable, capped, windowUnverified) {
        if (unavailable.length) return 'No moves returned from available datasets. Results are incomplete.';
        if (windowUnverified.length) return 'No qualifying moves in the returned rows. Requested window is unverified; results are incomplete.';
        if (capped.length) return 'No qualifying moves in the returned rows. Results are incomplete due to the row limit.';
        return 'No moves in this window.';
    }

    function renderResults(settled, fallbackStart, windowDays, status, cap, notice) {
        var aggregated = aggregateResults(settled, fallbackStart, windowDays);
        var unavailable = aggregated.categories.filter(function (item) { return item.state === 'unavailable'; });
        var capped = aggregated.categories.filter(function (item) { return item.state === 'capped'; });
        var windowUnverified = aggregated.categories.filter(function (item) {
            return item.state !== 'unavailable' && !item.windowVerified;
        });
        applyAvailabilityNotice(notice, unavailable, windowUnverified);
        applyCapNotice(cap, capped);
        if (unavailable.length === settled.length) {
            if (status) status.textContent = 'ERR';
            renderLoadError();
            return;
        }
        var incomplete = unavailable.length > 0 || capped.length > 0 || windowUnverified.length > 0;
        renderSummary(summarize(aggregated.rows), aggregated.windowStart, windowDays, incomplete);
        renderRows(aggregated.rows, emptyMessage(unavailable, capped, windowUnverified));
        if (status) status.textContent = incomplete ? 'PARTIAL' : 'OK';
    }

    async function load() {
        var generation = ++loadGeneration;
        var status = document.getElementById('changes-status');
        var cap = document.getElementById('changes-cap');
        var notice = document.getElementById('changes-unavailable');
        if (status) status.textContent = 'WAIT';
        setNotice(cap, '');
        setNotice(notice, '');
        renderLoading();
        renderRbaIndependent(generation);
        var windowDays = readWindowDays();
        var keys = selectedDatasets(readDataset());
        var fallbackStart = localWindowStart(windowDays);
        try {
            var settled = await Promise.all(keys.map(function (key) {
                return fetchDataset(key, windowDays, fallbackStart);
            }));
            if (generation !== loadGeneration) return;
            renderResults(settled, fallbackStart, windowDays, status, cap, notice);
        } catch (err) {
            if (generation !== loadGeneration) return;
            if (status) status.textContent = 'ERR';
            renderLoadError();
            setNotice(cap, '');
            setNotice(notice, 'Unable to verify the selected datasets.');
            logFailure('load', err);
        }
    }

    function bind() {
        var dataset = document.getElementById('changes-dataset');
        var windowSelect = document.getElementById('changes-window');
        if (dataset) dataset.addEventListener('change', load);
        if (windowSelect && windowSelect.tagName === 'SELECT') {
            var mode = bodyAttr('data-ar-changes-mode', 'recent');
            if (mode === 'week') windowSelect.value = '7';
            windowSelect.addEventListener('change', load);
        }
        load();
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', bind);
    } else {
        bind();
    }
})();
