(function () {
    'use strict';

    var DATASETS = {
        home_loans: { label: 'Home loans', path: '/api/home-loan-rates/changes' },
        savings: { label: 'Savings', path: '/api/savings-rates/changes' },
        term_deposits: { label: 'Term deposits', path: '/api/term-deposit-rates/changes' },
    };

    var ROW_LIMIT = 1000;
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

    async function fetchJson(url, timeoutMs) {
        var controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
        var timer = null;
        if (controller && Number.isFinite(timeoutMs) && timeoutMs > 0) {
            timer = setTimeout(function () { controller.abort(); }, timeoutMs);
        }
        try {
            var res = await fetch(url, {
                cache: 'default',
                credentials: 'omit',
                signal: controller ? controller.signal : undefined,
            });
            if (!res.ok) throw new Error('HTTP ' + res.status);
            return res.json();
        } finally {
            if (timer) clearTimeout(timer);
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

    function normalizeRows(payload, datasetKey, fallbackStart) {
        var rows = Array.isArray(payload && payload.rows) ? payload.rows : [];
        var apiWindow = payload && payload.window_start ? ymd(payload.window_start) : null;
        var start = apiWindow && apiWindow !== '—' ? apiWindow : fallbackStart;
        return rows.filter(function (row) {
            if (!hasInterestMove(row)) return false;
            var observed = ymd(row.collection_date);
            return !start || observed === '—' || observed >= start;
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

    function renderSummary(stats, windowStart, windowDays, rbaText, partial) {
        var totalLabel = partial ? String(stats.total) + '+' : String(stats.total);
        setText('changes-stat-total', totalLabel);
        setText('changes-stat-lenders', String(stats.lenders) + (partial ? '+' : ''));
        setText('changes-stat-updown', stats.up + ' / ' + stats.down + (partial ? ' · partial' : ''));
        setText('changes-stat-rba', rbaText || '—');
        setText(
            'changes-window-label',
            ymd(windowStart) + ' → ' + melbourneYmd(new Date()) + ' · ' + String(windowDays) + 'd · observed Δ'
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

    function renderRows(rows) {
        var tbody = document.getElementById('changes-tbody');
        if (!tbody) return;
        clearTbody(tbody);
        if (!rows.length) {
            var empty = document.createElement('tr');
            var td = document.createElement('td');
            td.colSpan = 6;
            td.className = 'changes-empty';
            td.textContent = 'No moves in this window.';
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
        setText('changes-stat-total', '—');
        setText('changes-stat-lenders', '—');
        setText('changes-stat-updown', '—');
        setText('changes-window-label', 'Unavailable');
        var tbody = document.getElementById('changes-tbody');
        if (!tbody) return;
        clearTbody(tbody);
        var tr = document.createElement('tr');
        var td = document.createElement('td');
        td.colSpan = 6;
        td.className = 'changes-empty';
        td.textContent = 'Failed to load moves.';
        tr.appendChild(td);
        tbody.appendChild(tr);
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

    function fetchDataset(key, windowDays, windowStart) {
        return fetchJson(changesUrl(DATASETS[key].path, windowDays, windowStart)).then(function (payload) {
            return { key: key, ok: true, payload: payload };
        }).catch(function () {
            return { key: key, ok: false, payload: { rows: [], total: 0 } };
        });
    }

    function fetchRbaIndependent() {
        return fetchJson(rbaUrl(), RBA_TIMEOUT_MS).then(function (payload) {
            return { key: 'rba', ok: true, payload: payload };
        }).catch(function () {
            return { key: 'rba', ok: false, payload: { rows: [] } };
        });
    }

    function aggregateResults(results, fallbackStart) {
        var rows = [];
        var windowStart = fallbackStart;
        var capped = false;
        var totalReported = 0;
        var anyOk = false;
        results.forEach(function (item) {
            if (!item || item.key === 'rba') return;
            if (item.ok) anyOk = true;
            var payload = item.payload || {};
            if (payload.window_start) windowStart = ymd(payload.window_start);
            totalReported += Number(payload.total) || 0;
            var part = normalizeRows(payload, item.key, fallbackStart);
            if ((Number(payload.total) || 0) > part.length) capped = true;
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
        return { rows: rows, windowStart: windowStart, capped: capped, totalReported: totalReported, anyOk: anyOk };
    }

    function applyCapNotice(cap, capped, totalReported, statsTotal) {
        if (!cap) return;
        if (capped) {
            cap.hidden = false;
            cap.textContent = 'Partial · table ' + statsTotal + ' of ' + totalReported + ' reported (cap ' + ROW_LIMIT + '/dataset).';
        } else {
            cap.hidden = true;
            cap.textContent = '';
        }
    }

    async function load() {
        var generation = ++loadGeneration;
        var status = document.getElementById('changes-status');
        var cap = document.getElementById('changes-cap');
        if (status) status.textContent = 'WAIT';
        var windowDays = readWindowDays();
        var datasetKey = readDataset();
        var keys = selectedDatasets(datasetKey);
        var fallbackStart = localWindowStart(windowDays);
        try {
            var settled = await Promise.all(keys.map(function (key) {
                return fetchDataset(key, windowDays, fallbackStart);
            }));
            if (generation !== loadGeneration) return;
            var aggregated = aggregateResults(settled, fallbackStart);
            if (!aggregated.anyOk) throw new Error('all datasets failed');
            var stats = summarize(aggregated.rows);
            if (aggregated.capped && aggregated.totalReported > stats.total) {
                stats.total = aggregated.totalReported;
            }
            renderSummary(stats, aggregated.windowStart, windowDays, '…', aggregated.capped);
            renderRows(aggregated.rows);
            applyCapNotice(cap, aggregated.capped, aggregated.totalReported, aggregated.rows.length);
            if (status) status.textContent = 'OK';
            fetchRbaIndependent().then(function (rbaItem) {
                if (generation !== loadGeneration) return;
                var rba = latestRba(rbaItem && rbaItem.payload && rbaItem.payload.rows);
                setText('changes-stat-rba', rba ? (rba.rate.toFixed(2) + '% · ' + rba.date) : '—');
            });
        } catch (err) {
            if (generation !== loadGeneration) return;
            if (status) status.textContent = 'ERR';
            renderLoadError();
            if (typeof console !== 'undefined' && console.error) {
                console.error('ar-changes load failed', err);
            }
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
