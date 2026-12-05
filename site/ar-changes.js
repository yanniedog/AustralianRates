(function () {
    'use strict';

    var esc = window._arEsc || function (v) {
        return String(v == null ? '' : v)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    };

    var DATASETS = {
        home_loans: { label: 'Home loans', path: '/api/home-loan-rates/changes' },
        savings: { label: 'Savings', path: '/api/savings-rates/changes' },
        term_deposits: { label: 'Term deposits', path: '/api/term-deposit-rates/changes' },
    };

    var ROW_LIMIT = 1000;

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
        var n = Number(value);
        if (!Number.isFinite(n)) return '—';
        return n.toFixed(2) + '%';
    }

    function fmtBps(value) {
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

    function origin() {
        return window.location.origin || 'https://www.australianrates.com';
    }

    function changesUrl(apiPath, windowDays) {
        var url = new URL(apiPath, origin());
        url.searchParams.set('window_days', String(windowDays));
        url.searchParams.set('limit', String(ROW_LIMIT));
        url.searchParams.set('offset', '0');
        return url.toString();
    }

    function rbaUrl() {
        return new URL('/api/home-loan-rates/rba/history', origin()).toString();
    }

    async function fetchJson(url) {
        var res = await fetch(url, { cache: 'default', credentials: 'omit' });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
    }

    function normalizeRows(payload, datasetKey) {
        var rows = Array.isArray(payload && payload.rows) ? payload.rows : [];
        return rows.map(function (row) {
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

    function renderSummary(stats, windowStart, windowDays, rbaText) {
        setText('changes-stat-total', String(stats.total));
        setText('changes-stat-lenders', String(stats.lenders));
        setText('changes-stat-updown', stats.up + ' / ' + stats.down);
        setText('changes-stat-rba', rbaText || '—');
        var end = ymd(new Date().toISOString());
        setText(
            'changes-window-label',
            ymd(windowStart) + ' → ' + end + ' · ' + String(windowDays) + 'd · observed Δ only'
        );
    }

    function renderRows(rows) {
        var tbody = document.getElementById('changes-tbody');
        if (!tbody) return;
        if (!rows.length) {
            tbody.innerHTML = '<tr><td class="changes-empty" colspan="6">No moves in this window.</td></tr>';
            return;
        }
        tbody.innerHTML = rows.map(function (row) {
            var delta = Number(row.delta_bps);
            var bpClass = !Number.isFinite(delta) || delta === 0
                ? ''
                : (delta > 0 ? ' changes-bp-up' : ' changes-bp-down');
            var datasetLabel = DATASETS[row.dataset] ? DATASETS[row.dataset].label : row.dataset;
            return (
                '<tr>' +
                    '<td>' + esc(ymd(row.collection_date)) + '</td>' +
                    '<td>' + esc(shortBank(row.bank_name)) + '</td>' +
                    '<td>' + esc(row.product_name || '—') + '</td>' +
                    '<td>' + esc(fmtRate(row.previous_rate) + ' → ' + fmtRate(row.new_rate)) + '</td>' +
                    '<td class="' + bpClass.trim() + '">' + esc(fmtBps(row.delta_bps)) + '</td>' +
                    '<td>' + esc(datasetLabel) + '</td>' +
                '</tr>'
            );
        }).join('');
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

    async function load() {
        var status = document.getElementById('changes-status');
        var cap = document.getElementById('changes-cap');
        if (status) status.textContent = 'WAIT';
        var windowDays = readWindowDays();
        var datasetKey = readDataset();
        var keys = selectedDatasets(datasetKey);
        try {
            var fetches = keys.map(function (key) {
                return fetchJson(changesUrl(DATASETS[key].path, windowDays)).then(function (payload) {
                    return { key: key, payload: payload };
                });
            });
            fetches.push(
                fetchJson(rbaUrl()).then(function (payload) {
                    return { key: 'rba', payload: payload };
                }).catch(function () {
                    return { key: 'rba', payload: { rows: [] } };
                })
            );
            var results = await Promise.all(fetches);
            var rows = [];
            var windowStart = null;
            var capped = false;
            var totalReported = 0;
            results.forEach(function (item) {
                if (item.key === 'rba') return;
                var payload = item.payload || {};
                if (!windowStart && payload.window_start) windowStart = payload.window_start;
                totalReported += Number(payload.total) || 0;
                var part = normalizeRows(payload, item.key);
                if ((Number(payload.total) || 0) > part.length) capped = true;
                rows = rows.concat(part);
            });
            rows.sort(function (a, b) {
                var da = ymd(a.collection_date);
                var db = ymd(b.collection_date);
                if (da === db) return Number(b.delta_bps) - Number(a.delta_bps);
                return da < db ? 1 : -1;
            });
            var rbaPayload = results.find(function (item) { return item.key === 'rba'; });
            var rba = latestRba(rbaPayload && rbaPayload.payload && rbaPayload.payload.rows);
            var rbaText = rba ? (rba.rate.toFixed(2) + '% · ' + rba.date) : '—';
            if (!windowStart) {
                windowStart = new Date(Date.now() - (windowDays - 1) * 86400000).toISOString().slice(0, 10);
            }
            renderSummary(summarize(rows), windowStart, windowDays, rbaText);
            renderRows(rows);
            if (cap) {
                if (capped) {
                    cap.hidden = false;
                    cap.textContent = 'Table capped at ' + ROW_LIMIT + ' rows per dataset (reported total ' + totalReported + ').';
                } else {
                    cap.hidden = true;
                    cap.textContent = '';
                }
            }
            if (status) status.textContent = 'OK';
        } catch (err) {
            if (status) status.textContent = 'ERR';
            setText('changes-stat-total', '—');
            setText('changes-stat-lenders', '—');
            setText('changes-stat-updown', '—');
            setText('changes-window-label', 'Unavailable');
            var tbody = document.getElementById('changes-tbody');
            if (tbody) {
                tbody.innerHTML = '<tr><td class="changes-empty" colspan="6">Failed to load moves.</td></tr>';
            }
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
