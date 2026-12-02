const express = require('express');
const path = require('path');
const fs = require('fs');
const multer = require('multer');
const XLSX = require('xlsx');
const { spawn, execFile } = require('child_process');
const cors = require('cors');
const cron = require('node-cron');

const registerAiRoutes = require('./ai_assistant');

const app = express();
const PORT = process.env.PORT || 4000;

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const UPLOADS_DIR = path.join(__dirname, 'uploads');
const HISTORY_DIR = path.join(__dirname, 'history');
const SCHEDULES_FILE = path.join(__dirname, 'schedules.json');

if (!fs.existsSync(UPLOADS_DIR)) fs.mkdirSync(UPLOADS_DIR);
if (!fs.existsSync(HISTORY_DIR)) fs.mkdirSync(HISTORY_DIR);
if (!fs.existsSync(SCHEDULES_FILE)) fs.writeFileSync(SCHEDULES_FILE, JSON.stringify([]));

const upload = multer({ dest: 'uploads/' });

// Every download gets a name of its own, stamped with when the report was
// written. Browsers that don't number repeat downloads — the Claude app's
// built-in one — silently replaced an older report of the same name.
function fileStamp(p) {
    const d = fs.statSync(p).mtime;
    const two = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}_${two(d.getHours())}${two(d.getMinutes())}`;
}

// --- Manual Run Logic ---
let validatorProcess = null;
let validatorLogs = [];
let cancelRequested = false;

// An SDR pass prints a line per row for half an hour and the server stays up
// between runs, so this array only ever grew. Only the tail is ever shown, so
// keep a window of it and drop the rest.
const LOG_LIMIT = 500;
function pushLog(chunk, prefix = '') {
    // stdout arrives in chunks, not lines: one 'data' event can carry six
    // rows, or half of one. Splitting here keeps a row per entry, so the tail
    // the UI shows is the last 20 rows rather than the last 20 chunks — and
    // so every stderr line carries the prefix, not just the first in a chunk.
    for (const line of String(chunk).split(/\r?\n/)) {
        if (line.trim()) validatorLogs.push(prefix + line.trim());
    }
    if (validatorLogs.length > LOG_LIMIT) {
        validatorLogs.splice(0, validatorLogs.length - LOG_LIMIT);
    }
}

function killValidatorProcess(reason = 'cancelled by user') {
    if (!validatorProcess) return false;
    cancelRequested = true;
    try {
        if (process.platform === 'win32') {
            // SIGTERM doesn't kill child processes on Windows reliably; use taskkill /T
            spawn('taskkill', ['/pid', String(validatorProcess.pid), '/f', '/t']);
        } else {
            validatorProcess.kill('SIGTERM');
        }
    } catch (e) {
        try { validatorProcess.kill(); } catch { /* ignore */ }
    }
    validatorLogs.push(`>>> ${reason}`);
    // Release the slot now. taskkill is asynchronous, and leaving the handle
    // in place until the process actually exits is what allowed a cancel
    // aimed at a dead run to be applied to the one that replaced it.
    validatorProcess = null;
    return true;
}

app.post('/api/tag-validator/cancel', (req, res) => {
    if (!validatorProcess) return res.json({ success: false, message: 'Nothing is running' });
    killValidatorProcess('Cancelled by user');
    res.json({ success: true });
});

app.post('/api/tag-validator/upload', upload.single('file'), (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
    const targetPath = path.join(__dirname, 'input_sites.xlsx');
    fs.copyFileSync(req.file.path, targetPath);
    res.json({ success: true, originalName: req.file.originalname });
});

// Single-URL quick run: create a temp Excel with one URL and run the validator
app.post('/api/tag-validator/run-single', (req, res) => {
    if (validatorProcess) return res.status(400).json({ error: 'Running' });
    const { url, mode } = req.body || {};
    if (!url) return res.status(400).json({ error: 'URL required' });

    // Write a single-URL Excel file
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.aoa_to_sheet([['URL'], [url.trim()]]);
    XLSX.utils.book_append_sheet(wb, ws, 'Sheet1');
    XLSX.writeFile(wb, path.join(__dirname, 'input_sites.xlsx'));

    const auditMode = mode || 'tealium';
    cancelRequested = false;
    validatorLogs = [`Quick Run: ${url} (${auditMode.toUpperCase()} MODE)...`];
    const pyCmd = process.platform === 'win32' ? 'python' : 'python3';
    validatorProcess = spawn(pyCmd, ['-u', 'bulk_tag_validator.py', '--mode', auditMode], { cwd: __dirname });

    const proc = validatorProcess;
    proc.stdout.on('data', d => pushLog(d));
    proc.stderr.on('data', d => pushLog(d, 'ERROR: '));
    proc.on('close', code => {
        validatorLogs.push(cancelRequested ? 'Run cancelled.' : `Finished with code ${code}`);
        // Only clear the handle if it still points at THIS process. A run
        // that was killed can take seconds to actually exit on Windows, and
        // by then a newer run may own the slot — nulling it there made the
        // server believe nothing was running and let a stale cancel land on
        // the live run.
        if (validatorProcess === proc) validatorProcess = null;
    });
    res.json({ success: true });
});

app.post('/api/tag-validator/run', (req, res) => {
    if (validatorProcess) return res.status(400).json({ error: 'Running' });
    const mode = req.body.mode || 'tealium'; // Default to tealium if not specified
    cancelRequested = false;
    validatorLogs = [`Starting Manual Run (${mode.toUpperCase()} MODE)...` ];
    const pyCmd = process.platform === 'win32' ? 'python' : 'python3';
    validatorProcess = spawn(pyCmd, ['-u', 'bulk_tag_validator.py', '--mode', mode], { cwd: __dirname });

    const proc = validatorProcess;
    proc.stdout.on('data', d => pushLog(d));
    proc.stderr.on('data', d => pushLog(d, 'ERROR: '));
    proc.on('close', code => {
        validatorLogs.push(cancelRequested ? 'Run cancelled.' : `Finished with code ${code}`);
        // Only clear the handle if it still points at THIS process. A run
        // that was killed can take seconds to actually exit on Windows, and
        // by then a newer run may own the slot — nulling it there made the
        // server believe nothing was running and let a stale cancel land on
        // the live run.
        if (validatorProcess === proc) validatorProcess = null;
    });
    res.json({ success: true });
});

app.get('/api/tag-validator/status', (req, res) => {
    res.json({ running: !!validatorProcess, cancelled: cancelRequested && !validatorProcess, logs: validatorLogs.slice(-20) });
});

// Which audit produced a validation report, read from its own header row.
// Keeping the last run's mode in memory named the file wrongly after a server
// restart, or after an SDR run in between ("Report-sdr.xlsx").
function reportMode(ws) {
    const range = XLSX.utils.decode_range(ws['!ref'] || 'A1');
    range.e.r = range.s.r;
    const header = XLSX.utils.sheet_to_json(ws, { header: 1, range: XLSX.utils.encode_range(range) })[0] || [];
    if (header.includes('Total_Elements')) return 'clicks';
    if (header.includes('Tealium_Loaded')) return 'tealium';
    if (header.includes('GA4_Fired')) return 'ga4';
    return '';
}

app.get('/api/tag-validator/results', (req, res) => {
    const p = path.join(__dirname, 'validation_results.xlsx');
    if (!fs.existsSync(p)) return res.json({ results: [] });
    const wb = XLSX.readFile(p);
    const ws = wb.Sheets[wb.SheetNames[0]];
    res.json({ results: XLSX.utils.sheet_to_json(ws), mode: reportMode(ws) });
});

app.get('/api/tag-validator/download', (req, res) => {
    const p = path.join(__dirname, 'validation_results.xlsx');
    if (!fs.existsSync(p))
        return res.status(404).send('No report yet — run a validation first.');
    let mode = '';
    try {
        const wb = XLSX.readFile(p, { sheetRows: 1 });
        mode = reportMode(wb.Sheets[wb.SheetNames[0]]);
    } catch { /* an unreadable header still gets the file handed over */ }
    const label = { tealium: 'Tealium-Adobe', ga4: 'GA4-GTM', clicks: 'Click-Tracking' }[mode] || 'Tag-Validation';
    res.download(p, `Report-${label}_${fileStamp(p)}.xlsx`);
});

// ============================================================
// SDR VALIDATION — automate a manual Solution Design Reference QA pass.
// The operator uploads their own SDR workbook, picks the sheet and the GA4
// property to validate against, and gets the same sheet back with the QA
// column filled in and a reason beside every failure.
// ============================================================

const SDR_PATH = path.join(__dirname, 'sdr_input.xlsx');
// Remember which file is loaded. A team runs SDRs for several different
// sites, and a picker showing the previous client's sheets with no hint that
// the upload never happened is how the wrong site gets QA'd.
const SDR_NAME_PATH = path.join(__dirname, 'sdr_input.name.txt');

function currentSdrName() {
    try { return fs.readFileSync(SDR_NAME_PATH, 'utf8').trim(); } catch { return ''; }
}

// A run leaves three files, and they only make sense together. Moving just
// the checkpoint aside left the previous run's flat report in place, and the
// Flat report button handed that out — often another site's — mid-run.
const SDR_OUTPUTS = ['sdr_results.json', 'sdr_filled.xlsx', 'sdr_results.xlsx'];

function archiveSdrOutputs() {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
    for (const name of SDR_OUTPUTS) {
        const live = path.join(__dirname, name);
        if (!fs.existsSync(live)) continue;
        const ext = path.extname(name);
        try {
            fs.renameSync(live, path.join(__dirname, `${path.basename(name, ext)}.prev-${stamp}${ext}`));
        } catch {
            try { fs.unlinkSync(live); } catch {}
        }
    }
}

app.post('/api/sdr/upload', upload.single('file'), (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
    try {
        fs.copyFileSync(req.file.path, SDR_PATH);
        fs.writeFileSync(SDR_NAME_PATH, req.file.originalname || 'SDR.xlsx');
        try { fs.unlinkSync(req.file.path); } catch {}
        // A new SDR invalidates the previous run completely — different site,
        // different rows. Archive it rather than leaving it to be mistaken
        // for results belonging to this file.
        archiveSdrOutputs();
    } catch (e) {
        return res.status(500).json({ error: 'Could not save file: ' + e.message });
    }
    // Read the sheet list straight away so the UI can offer a picker.
    const pyCmd = process.platform === 'win32' ? 'python' : 'python3';
    execFile(pyCmd, ['bulk_tag_validator.py', '--list-sdr-sheets', SDR_PATH],
        { cwd: __dirname, maxBuffer: 8 * 1024 * 1024 },
        (err, stdout) => {
            if (err) return res.json({ success: true, originalName: req.file.originalname, sheets: [] });
            let sheets = [];
            try { sheets = JSON.parse(stdout); } catch {}
            res.json({ success: true, originalName: req.file.originalname, sheets });
        });
});

app.get('/api/sdr/sheets', (req, res) => {
    if (!fs.existsSync(SDR_PATH)) return res.json({ sheets: [], fileName: '' });
    const pyCmd = process.platform === 'win32' ? 'python' : 'python3';
    execFile(pyCmd, ['bulk_tag_validator.py', '--list-sdr-sheets', SDR_PATH],
        { cwd: __dirname, maxBuffer: 8 * 1024 * 1024 },
        (err, stdout) => {
            if (err) return res.json({ sheets: [], fileName: currentSdrName(), error: String(err).slice(0, 200) });
            let sheets = [];
            try { sheets = JSON.parse(stdout); } catch {}
            res.json({ sheets, fileName: currentSdrName() });
        });
});

// Detect which GA4 properties a page actually sends to, so the operator picks
// from real IDs instead of typing one from memory.
app.post('/api/sdr/detect-ga4', (req, res) => {
    if (validatorProcess) return res.status(400).json({ error: 'Another run is in progress' });
    const url = (req.body && req.body.url || '').trim();
    if (!url) return res.status(400).json({ error: 'URL required' });
    const pyCmd = process.platform === 'win32' ? 'python' : 'python3';
    execFile(pyCmd, ['detect_ga4.py', url], { cwd: __dirname, maxBuffer: 4 * 1024 * 1024, timeout: 120000 },
        (err, stdout) => {
            let out = { ids: [], gtm: [] };
            try { out = JSON.parse(stdout); } catch {}
            if (err && !out.ids.length) out.error = String(err).slice(0, 200);
            res.json(out);
        });
});

app.post('/api/sdr/run', (req, res) => {
    if (validatorProcess) return res.status(400).json({ error: 'Running' });
    if (!fs.existsSync(SDR_PATH)) return res.status(400).json({ error: 'Upload an SDR file first' });
    const { sheet, ga4Id, startUrl, qaColumn, resume, findUntagged,
            authUser, authPass } = req.body || {};
    if (!ga4Id) return res.status(400).json({ error: 'Select which GA4 measurement ID to validate against' });

    const args = ['-u', 'bulk_tag_validator.py', '--mode', 'sdr', '--sdr', SDR_PATH,
                  '--ga4-id', ga4Id, '--ga4-mode', 'specific'];
    if (sheet) args.push('--sdr-sheet', sheet);
    if (startUrl) args.push('--start-url', startUrl);
    if (qaColumn) args.push('--qa-column', qaColumn);
    // Continue an interrupted run rather than re-clicking hundreds of rows.
    if (resume) args.push('--resume');
    // The untagged-element scan clicks every control the SDR never mentions,
    // at a page load each. It triples how long a pass takes, so a plain run
    // tests the sheet's rows and this only happens when it was asked for.
    if (findUntagged) args.push('--find-untagged');
    // A fresh run must not inherit the previous run's checkpoint — but it must
    // not destroy it either. These passes take half an hour, and deleting the
    // last one the moment someone starts another (or mis-clicks Run) throws
    // away finished work that cannot be recovered. Archive it instead, so the
    // previous results are always still on disk.
    if (!resume) archiveSdrOutputs();

    cancelRequested = false;
    validatorLogs = [`Starting SDR validation — sheet "${sheet || '(auto)'}" against ${ga4Id}...`];
    if (findUntagged) validatorLogs.push('Untagged-element scan is on — this run will also click and photograph controls the SDR never mentions, which takes considerably longer.');
    const pyCmd = process.platform === 'win32' ? 'python' : 'python3';
    // Credentials for a protected staging site travel in the environment, not
    // in argv: anything on the command line is readable by every process on
    // the machine. They are never written to disk either — a new run asks for
    // them again.
    const env = { ...process.env };
    if (authUser || authPass) {
        env.TV_AUTH_USER = authUser || '';
        env.TV_AUTH_PASS = authPass || '';
        validatorLogs.push(`Signing in as "${authUser || '(no user)'}" where the site asks.`);
    } else {
        delete env.TV_AUTH_USER;
        delete env.TV_AUTH_PASS;
    }
    validatorProcess = spawn(pyCmd, args, { cwd: __dirname, env });
    const proc = validatorProcess;
    proc.stdout.on('data', d => pushLog(d));
    proc.stderr.on('data', d => pushLog(d, 'ERROR: '));
    proc.on('close', code => {
        validatorLogs.push(cancelRequested ? 'Run cancelled.' : `Finished with code ${code}`);
        // Only clear the handle if it still points at THIS process. A run
        // that was killed can take seconds to actually exit on Windows, and
        // by then a newer run may own the slot — nulling it there made the
        // server believe nothing was running and let a stale cancel land on
        // the live run.
        if (validatorProcess === proc) validatorProcess = null;
    });
    res.json({ success: true });
});

app.get('/api/sdr/results', (req, res) => {
    const p = path.join(__dirname, 'sdr_results.json');
    if (!fs.existsSync(p)) return res.json({ results: [] });
    try {
        res.json(JSON.parse(fs.readFileSync(p, 'utf8')));
    } catch {
        res.json({ results: [] });
    }
});

// Two downloads: the operator's own SDR with verdicts filled in (what they
// hand over), and a flat one-row-per-case report.
app.get('/api/sdr/download', (req, res) => {
    const flat = (req.query.type || 'filled') === 'report';
    const p = path.join(__dirname, flat ? 'sdr_results.xlsx' : 'sdr_filled.xlsx');
    if (!fs.existsSync(p)) {
        return res.status(404).send(flat
            ? 'No flat report yet — it is written when an SDR run finishes.'
            : 'No SDR report yet — run a validation first.');
    }
    // Name it after the SDR it came from: runs for several sites otherwise
    // pile up as indistinguishable "SDR-QA-Filled (8).xlsx".
    const site = path.parse(currentSdrName()).name.replace(/[\\/:*?"<>|]+/g, '').replace(/^[\s_]+|\s+$/g, '');
    // A run rewrites this workbook after every page, so a download can land
    // mid-swap. Answer that with a message the UI can show rather than
    // dropping the connection: a dropped connection reaches the browser as
    // "could not reach the server", which sends people hunting a crash that
    // did not happen.
    const name = `${flat ? 'SDR-QA-Report' : 'SDR-QA-Filled'}${site ? '_' + site : ''}_${fileStamp(p)}.xlsx`;
    res.download(p, name, (err) => {
        if (!err) return;
        if (res.headersSent) { try { res.end(); } catch {} return; }
        res.status(503).send('The report is being rewritten right now — try again in a few seconds.');
    });
});

// === DOMAIN CRAWL: discover same-domain URLs ===
app.post('/api/tag-validator/crawl', (req, res) => {
    if (validatorProcess) return res.status(400).json({ error: 'Running' });
    const { url, maxPages } = req.body || {};
    if (!url) return res.status(400).json({ error: 'URL required' });
    // 0 or missing = unlimited (crawl every reachable same-domain page)
    const rawMax = parseInt(maxPages, 10);
    const max = (Number.isFinite(rawMax) && rawMax > 0) ? rawMax : 0;

    ['crawled_urls.xlsx', 'validation_results.xlsx', 'validation_results.json'].forEach(f => {
        const p = path.join(__dirname, f);
        if (fs.existsSync(p)) fs.unlinkSync(p);
    });

    cancelRequested = false;
    validatorLogs = [`Crawling ${url} (${max === 0 ? 'unlimited' : 'max ' + max} pages)...`];
    const pyCmd = process.platform === 'win32' ? 'python' : 'python3';
    validatorProcess = spawn(pyCmd, ['-u', 'domain_crawler.py', url, String(max)], { cwd: __dirname });
    const crawlProc = validatorProcess;
    crawlProc.stdout.on('data', d => pushLog(d));
    crawlProc.stderr.on('data', d => pushLog(d, 'ERROR: '));
    crawlProc.on('close', code => {
        validatorLogs.push(cancelRequested ? 'Crawl cancelled.' : `Crawl finished with code ${code}`);
        if (validatorProcess === crawlProc) validatorProcess = null;
    });
    res.json({ success: true });
});

// === DOMAIN CRAWL + VALIDATE chained ===
app.post('/api/tag-validator/crawl-and-validate', (req, res) => {
    if (validatorProcess) return res.status(400).json({ error: 'Running' });
    const { url, maxPages, mode } = req.body || {};
    if (!url) return res.status(400).json({ error: 'URL required' });
    const rawMax = parseInt(maxPages, 10);
    const max = (Number.isFinite(rawMax) && rawMax > 0) ? rawMax : 0;
    const auditMode = mode || 'tealium';

    ['crawled_urls.xlsx', 'validation_results.xlsx', 'validation_results.json'].forEach(f => {
        const p = path.join(__dirname, f);
        if (fs.existsSync(p)) fs.unlinkSync(p);
    });

    cancelRequested = false;
    validatorLogs = [`Crawling ${url} (${max === 0 ? 'unlimited' : 'max ' + max} pages)...`];
    const pyCmd = process.platform === 'win32' ? 'python' : 'python3';
    validatorProcess = spawn(pyCmd, ['-u', 'domain_crawler.py', url, String(max)], { cwd: __dirname });
    const cvProc = validatorProcess;
    cvProc.stdout.on('data', d => pushLog(d));
    cvProc.stderr.on('data', d => pushLog(d, 'ERROR: '));
    cvProc.on('close', code => {
        // Another run may already own the slot; never touch it if so.
        if (validatorProcess !== cvProc) return;
        if (cancelRequested) {
            validatorLogs.push('Crawl cancelled. Validation phase skipped.');
            validatorProcess = null;
            return;
        }
        validatorLogs.push(`Crawl finished (code ${code}). Starting ${auditMode.toUpperCase()} validation...`);
        if (code !== 0) { validatorProcess = null; return; }
        validatorProcess = spawn(pyCmd, ['-u', 'bulk_tag_validator.py', '--mode', auditMode], { cwd: __dirname });
        const valProc = validatorProcess;
        valProc.stdout.on('data', d => pushLog(d));
        valProc.stderr.on('data', d => pushLog(d, 'ERROR: '));
        valProc.on('close', c2 => {
            validatorLogs.push(cancelRequested ? 'Validation cancelled.' : `Validation finished with code ${c2}`);
            if (validatorProcess === valProc) validatorProcess = null;
        });
    });
    res.json({ success: true });
});

app.get('/api/tag-validator/crawled-urls', (req, res) => {
    const p = path.join(__dirname, 'crawled_urls.xlsx');
    if (!fs.existsSync(p)) return res.json({ urls: [] });
    const wb = XLSX.readFile(p);
    const rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]]);
    res.json({ urls: rows.map(r => r.URL).filter(Boolean) });
});

app.get('/api/tag-validator/crawled-urls/download', (req, res) => {
    const p = path.join(__dirname, 'crawled_urls.xlsx');
    if (!fs.existsSync(p)) return res.status(404).send('No crawled URL list — run a crawl first.');
    res.download(p, `Crawled_URLs_${fileStamp(p)}.xlsx`);
});

// Rich per-element click tracking data (GA4 events + Adobe calls per click)
app.get('/api/tag-validator/click-results', (req, res) => {
    const p = path.join(__dirname, 'click_results.json');
    if (!fs.existsSync(p)) return res.json({ results: [] });
    try {
        const d = JSON.parse(fs.readFileSync(p, 'utf8'));
        res.json({ results: d.results || [] });
    } catch {
        res.json({ results: [] });
    }
});



// --- Email alerts (Brevo HTTP API) ---
// Sent over HTTPS:443, which cloud hosts allow — unlike SMTP ports 465/587
// that Hugging Face Spaces block outright.
const MAIL_CONFIG_FILE = path.join(__dirname, 'mail_config.json');

function loadMailCreds() {
    // In-app config takes precedence; env vars are a fallback.
    if (fs.existsSync(MAIL_CONFIG_FILE)) {
        try {
            const c = JSON.parse(fs.readFileSync(MAIL_CONFIG_FILE, 'utf8'));
            if (c.apiKey && c.sender)
                return { apiKey: String(c.apiKey).trim(), sender: String(c.sender).trim() };
        } catch { /* ignore */ }
    }
    if (process.env.BREVO_API_KEY && process.env.BREVO_SENDER)
        return { apiKey: process.env.BREVO_API_KEY.trim(), sender: process.env.BREVO_SENDER.trim() };
    return null;
}

async function sendViaBrevo(creds, message) {
    const recipients = String(message.to || '')
        .split(',').map(s => s.trim()).filter(Boolean)
        .map(email => ({ email }));
    if (!recipients.length) throw new Error('No recipient email configured');

    const payload = {
        sender: { email: creds.sender, name: 'Tag Validator' },
        to: recipients,
        subject: message.subject,
        htmlContent: message.html,
    };
    if (message.attachments && message.attachments.length) {
        payload.attachment = message.attachments
            .filter(a => a.path && fs.existsSync(a.path))
            .map(a => ({ name: a.filename, content: fs.readFileSync(a.path).toString('base64') }));
    }

    let resp;
    try {
        resp = await fetch('https://api.brevo.com/v3/smtp/email', {
            method: 'POST',
            headers: {
                'api-key': creds.apiKey,
                'content-type': 'application/json',
                'accept': 'application/json',
            },
            body: JSON.stringify(payload),
            signal: AbortSignal.timeout(15000),
        });
    } catch (e) {
        throw new Error('Could not reach Brevo API: ' + ((e && e.message) || e));
    }
    if (!resp.ok) {
        const body = await resp.text().catch(() => '');
        if (resp.status === 401)
            throw new Error('Brevo rejected the API key — check it in Email Settings.');
        if (resp.status === 400 && /sender/i.test(body))
            throw new Error('Brevo: sender email is not a verified sender on your account. ' + body);
        throw new Error(`Brevo API error ${resp.status}: ${body}`);
    }
}

function mailerReady() {
    return !!loadMailCreds();
}

app.get('/api/mail-config', (req, res) => {
    const c = loadMailCreds();
    res.json({ configured: !!c, sender: c ? c.sender : '' });
});

app.post('/api/mail-config', (req, res) => {
    const { apiKey, sender } = req.body || {};
    if (!apiKey || !sender)
        return res.status(400).json({ error: 'Brevo API key and sender email required' });
    fs.writeFileSync(MAIL_CONFIG_FILE,
        JSON.stringify({ apiKey: String(apiKey).trim(), sender: String(sender).trim() }, null, 2));
    res.json({ success: true, sender: String(sender).trim() });
});

app.delete('/api/mail-config', (req, res) => {
    if (fs.existsSync(MAIL_CONFIG_FILE)) fs.unlinkSync(MAIL_CONFIG_FILE);
    res.json({ success: true });
});

function analyzeFailures() {
    const p = path.join(__dirname, 'validation_results.xlsx');
    if (!fs.existsSync(p)) return { failed: [], total: 0 };
    const wb = XLSX.readFile(p);
    const rows = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]]);
    const failed = [];
    for (const r of rows) {
        const reasons = [];
        if (r.Error) reasons.push(String(r.Error));
        const passKeys = ['Tealium_Loaded', 'Adobe_Loaded', 'GTM_Loaded', 'GA4_Fired'];
        const present = passKeys.filter(k => k in r);
        if (present.length && !present.some(k => r[k] === 'PASS'))
            reasons.push('No analytics tag detected');
        if (reasons.length) failed.push({ url: r.URL, reasons });
    }
    return { failed, total: rows.length };
}

async function sendAlertEmail(recipients, label) {
    const creds = loadMailCreds();
    if (!creds) throw new Error('Email not configured — set your Brevo API key in the app (Email Settings)');
    if (!recipients) throw new Error('No recipient email configured');
    const { failed, total } = analyzeFailures();
    const ok = total - failed.length;
    const when = new Date().toLocaleString();
    const rows = failed.length
        ? failed.map(f => `<tr><td style="padding:6px 10px;border:1px solid #ddd">${f.url}</td>` +
            `<td style="padding:6px 10px;border:1px solid #ddd;color:#b91c1c">${f.reasons.join('<br>')}</td></tr>`).join('')
        : `<tr><td colspan="2" style="padding:10px;color:#16a34a">All sites passed.</td></tr>`;
    const html = `
      <div style="font-family:Arial,sans-serif;color:#1e293b">
        <h2 style="margin:0 0 4px">Tag Validation — Scheduled Run Complete</h2>
        <p style="color:#64748b;margin:0 0 6px">${label || ''} · ${when}</p>
        <p><b>Total:</b> ${total} &nbsp;|&nbsp; <b style="color:#16a34a">Passed:</b> ${ok}
           &nbsp;|&nbsp; <b style="color:#b91c1c">Failed:</b> ${failed.length}</p>
        <h3 style="margin:14px 0 6px">Failed Websites</h3>
        <table style="border-collapse:collapse;font-size:13px">
          <tr style="background:#f1f5f9">
            <th style="padding:6px 10px;border:1px solid #ddd;text-align:left">Website</th>
            <th style="padding:6px 10px;border:1px solid #ddd;text-align:left">Reason</th></tr>
          ${rows}
        </table>
        <p style="color:#94a3b8;font-size:12px;margin-top:16px">Full report attached.</p>
      </div>`;
    const xlsxPath = path.join(__dirname, 'validation_results.xlsx');
    await sendViaBrevo(creds, {
        to: recipients,
        subject: `[Tag Validator] Run complete — ${failed.length} failed of ${total}`,
        html,
        attachments: fs.existsSync(xlsxPath)
            ? [{ filename: 'Tag-Validation-Report.xlsx', path: xlsxPath }] : [],
    });
    return { total, failed: failed.length };
}

app.get('/api/mailer-status', (req, res) => res.json({ mailerReady: mailerReady() }));

app.post('/api/test-email', async (req, res) => {
    try {
        const r = await sendAlertEmail((req.body && req.body.email), 'Manual test');
        res.json({ success: true, message: `Test email sent (${r.failed} failed / ${r.total})` });
    } catch (e) {
        res.status(400).json({ error: e.message });
    }
});

// --- Scheduling Logic ---
const activeCronJobs = {};

function getSchedules() {
    try {
        return JSON.parse(fs.readFileSync(SCHEDULES_FILE, 'utf8'));
    } catch {
        return [];
    }
}

function saveSchedules(data) {
    fs.writeFileSync(SCHEDULES_FILE, JSON.stringify(data, null, 2));
}

function getCronExpression(frequency) {
    switch (frequency) {
        case 'hourly': return '0 * * * *';
        case 'daily': return '0 0 * * *';
        case 'weekly': return '0 0 * * 0';
        case 'monthly': return '0 0 1 * *';
        case 'every_minute': return '* * * * *'; // For testing
        default: return '0 0 * * *';
    }
}

function executeScheduledJob(schedule) {
    console.log(`[Scheduler] Executing job ${schedule.id} (${schedule.filename})`);
    
    // Copy the scheduled input file to the main input file location
    const inputPath = path.join(__dirname, 'input_sites.xlsx');
    if (fs.existsSync(schedule.filePath)) {
        fs.copyFileSync(schedule.filePath, inputPath);
    } else {
        console.log(`[Scheduler] File missing for job ${schedule.id}`);
        return;
    }

    const pyCmd = process.platform === 'win32' ? 'python' : 'python3';
    const proc = spawn(pyCmd, ['-u', 'bulk_tag_validator.py'], { cwd: __dirname });
    
    proc.on('close', code => {
        console.log(`[Scheduler] Job ${schedule.id} finished with code ${code}`);
        const resultFile = path.join(__dirname, 'validation_results.xlsx');
        if (fs.existsSync(resultFile)) {
            const dateStr = new Date().toISOString().replace(/[:.]/g, '-');
            const historyName = `Schedule_${schedule.id.substring(0, 4)}_${dateStr}.xlsx`;
            const historyPath = path.join(HISTORY_DIR, historyName);
            fs.copyFileSync(resultFile, historyPath);
            
            // Update last run time + send the alert email
            const schedules = getSchedules();
            const idx = schedules.findIndex(s => s.id === schedule.id);
            const recipient = (idx !== -1 ? schedules[idx].email : schedule.email) || '';
            if (recipient && mailerReady()) {
                sendAlertEmail(recipient, `Schedule ${schedule.id.substring(0, 4)} (${schedule.filename})`)
                    .then(r => {
                        if (idx !== -1) schedules[idx].lastStatus =
                            `Emailed ${recipient} — ${r.failed} failed / ${r.total}`;
                        if (idx !== -1) saveSchedules(schedules);
                    })
                    .catch(e => {
                        if (idx !== -1) { schedules[idx].lastStatus = 'Email failed: ' + e.message; saveSchedules(schedules); }
                        console.log('[Scheduler] Email error:', e.message);
                    });
            } else if (recipient) {
                if (idx !== -1) schedules[idx].lastStatus = 'Email skipped: Brevo not configured';
                console.log('[Scheduler] Email skipped: Brevo API key / sender not configured');
            }
            if (idx !== -1) {
                schedules[idx].lastRun = new Date().toISOString();
                saveSchedules(schedules);
            }
        }
    });
}

function initCronJobs() {
    const schedules = getSchedules();
    schedules.forEach(schedule => {
        const expr = getCronExpression(schedule.frequency);
        if (cron.validate(expr)) {
            const job = cron.schedule(expr, () => executeScheduledJob(schedule));
            activeCronJobs[schedule.id] = job;
        }
    });
    console.log(`[Scheduler] Initialized ${schedules.length} scheduled jobs.`);
}

app.post('/api/schedule/add', upload.single('file'), (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
    const frequency = req.body.frequency || 'daily';
    const email = (req.body.email || '').trim();

    const scheduleId = uuidv4();
    const storedFilePath = path.join(UPLOADS_DIR, `sched_${scheduleId}.xlsx`);
    fs.renameSync(req.file.path, storedFilePath);

    const newSchedule = {
        id: scheduleId,
        filename: req.file.originalname,
        filePath: storedFilePath,
        frequency: frequency,
        email: email,
        createdAt: new Date().toISOString(),
        lastRun: null,
        lastStatus: ''
    };

    const schedules = getSchedules();
    schedules.push(newSchedule);
    saveSchedules(schedules);

    const expr = getCronExpression(frequency);
    const job = cron.schedule(expr, () => executeScheduledJob(newSchedule));
    activeCronJobs[scheduleId] = job;

    res.json({ success: true, schedule: newSchedule });
});

app.get('/api/schedule/list', (req, res) => {
    res.json({ schedules: getSchedules() });
});

app.delete('/api/schedule/cancel/:id', (req, res) => {
    const id = req.params.id;
    if (activeCronJobs[id]) {
        activeCronJobs[id].stop();
        delete activeCronJobs[id];
    }
    const schedules = getSchedules().filter(s => s.id !== id);
    saveSchedules(schedules);
    res.json({ success: true });
});

app.get('/api/schedule/history', (req, res) => {
    const files = fs.readdirSync(HISTORY_DIR).filter(f => f.endsWith('.xlsx'));
    const history = files.map(f => {
        const stats = fs.statSync(path.join(HISTORY_DIR, f));
        return {
            filename: f,
            date: stats.mtime.toISOString(),
            size: stats.size
        };
    }).sort((a, b) => new Date(b.date) - new Date(a.date));
    res.json({ history });
});

app.get('/api/schedule/download/:filename', (req, res) => {
    // A bare .xlsx name from history/ only. The parameter arrives URL-decoded,
    // so "..%2Fmail_config.json" walked out of the folder and served any file
    // the server could read.
    const name = req.params.filename;
    const p = path.join(HISTORY_DIR, path.basename(name));
    if (path.basename(name) === name && name.endsWith('.xlsx') && fs.existsSync(p)) res.download(p);
    else res.status(404).json({ error: 'Not found' });
});

initCronJobs();

// --- AI Assistant (Groq chatbot) ---
registerAiRoutes(app, { rootDir: __dirname });

app.listen(PORT, () => console.log(`Tag Validator running at http://localhost:${PORT}`));
