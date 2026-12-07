/* 拾光阅读 —— 主逻辑
 * 结构：工具函数 → 数据库 → 设置 → txt转epub → 导入 → 书架 → 阅读器 → PWA → 启动
 */
import { makeBook } from './vendor/foliate/view.js'
import { zipSync, strToU8 } from './vendor/foliate/vendor/fflate-full.js'

/* ================= 工具 ================= */
const $ = s => document.querySelector(s)
const escapeHTML = s => String(s).replace(/[&<>"']/g, c =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
let toastTimer
const toast = msg => {
    const el = $('#toast')
    el.textContent = msg
    el.classList.add('show')
    clearTimeout(toastTimer)
    toastTimer = setTimeout(() => el.classList.remove('show'), 2600)
}
const uuid = () => (crypto.randomUUID ? crypto.randomUUID()
    : 'id-' + Date.now() + '-' + Math.random().toString(36).slice(2))
const formatLangMap = x => {
    if (x == null) return ''
    if (typeof x === 'string') return x
    if (typeof x === 'object') { const k = Object.keys(x)[0]; return x[k] ?? '' }
    return ''
}
const formatAuthor = a => {
    if (a == null) return ''
    if (typeof a === 'string') return a
    if (Array.isArray(a)) return a.map(x => formatLangMap(x?.name ?? x)).filter(Boolean).join('、')
    return formatLangMap(a.name ?? a)
}
const basename = name => name.replace(/\.[^.]+$/, '')
const fileExt = name => (name.split('.').pop() || '').toLowerCase()
const fmtSize = n => n > 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB'

/* ================= IndexedDB ================= */
const DB_NAME = 'shiguang-reader', STORE = 'books'
const openDB = () => new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1)
    req.onupgradeneeded = () => req.result.createObjectStore(STORE, { keyPath: 'id' })
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
})
let db
const dbAll = () => new Promise((res, rej) => {
    const r = db.transaction(STORE).objectStore(STORE).getAll()
    r.onsuccess = () => res(r.result ?? []); r.onerror = () => rej(r.error)
})
const dbGet = id => new Promise((res, rej) => {
    const r = db.transaction(STORE).objectStore(STORE).get(id)
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error)
})
const dbPut = rec => new Promise((res, rej) => {
    const r = db.transaction(STORE, 'readwrite').objectStore(STORE).put(rec)
    r.onsuccess = () => res(); r.onerror = () => rej(r.error)
})
const dbDelete = id => new Promise((res, rej) => {
    const r = db.transaction(STORE, 'readwrite').objectStore(STORE).delete(id)
    r.onsuccess = () => res(); r.onerror = () => rej(r.error)
})

/* ================= 阅读偏好设置 ================= */
const DEFAULT_SETTINGS = { fontSize: 17, theme: 'auto', flow: 'paginated' }
let settings = { ...DEFAULT_SETTINGS, ...JSON.parse(localStorage.getItem('sg-settings') || '{}') }
const saveSettings = () => localStorage.setItem('sg-settings', JSON.stringify(settings))

const THEMES = {
    light:  { bg: '#fbfaf7', fg: '#2a2d33', link: '#3a6fa8', dark: false },
    sepia:  { bg: '#f0e6d2', fg: '#5b4a34', link: '#3a6fa8', dark: false },
    dark:   { bg: '#16181d', fg: '#c9ced6', link: '#7fb0e8', dark: true  },
}
const systemDark = () => matchMedia('(prefers-color-scheme: dark)').matches
const resolveTheme = () => settings.theme === 'auto'
    ? (systemDark() ? THEMES.dark : THEMES.light) : THEMES[settings.theme]

function applyTheme() {
    document.documentElement.dataset.theme = settings.theme
    const meta = $('meta[name="theme-color"]')
    if (meta) meta.content = resolveTheme().bg
    applyContentStyles()
}

/* ================= txt → EPUB ================= */
async function decodeTextFile(file) {
    const buf = await file.arrayBuffer()
    const u8 = new Uint8Array(buf)
    if (u8[0] === 0xFF && u8[1] === 0xFE) return new TextDecoder('utf-16le').decode(buf)
    if (u8[0] === 0xFE && u8[1] === 0xFF) return new TextDecoder('utf-16be').decode(buf)
    try { return new TextDecoder('utf-8', { fatal: true }).decode(buf) }
    catch (e) { try { return new TextDecoder('gb18030', { fatal: true }).decode(buf) } catch (e2) {
        try { return new TextDecoder('big5', { fatal: true }).decode(buf) } catch (e3) {
            return new TextDecoder('utf-8').decode(buf) } } }
}
const TXT_CHUNK = 24000 // 每章约 2.4 万字符

async function txtToEpub(file) {
    let text = await decodeTextFile(file)
    text = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
    const lines = text.split('\n').map(s => s.trim()).filter(Boolean)
    if (!lines.length) throw new Error('文件内容为空')

    // 分章
    const chapters = []
    let cur = []
    let count = 0
    for (const line of lines) {
        cur.push(line); count += line.length
        if (count >= TXT_CHUNK) { chapters.push(cur); cur = []; count = 0 }
    }
    if (cur.length) chapters.push(cur)
    if (!chapters.length) chapters.push([' '])

    const title = basename(file.name)
    const escTitle = escapeHTML(title)

    const containerXML = `<?xml version="1.0" encoding="UTF-8"?>
<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles>
</container>`

    let manifest = `<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
<item id="css" href="style.css" media-type="text/css"/>`
    let spine = '', navList = '', ncxPoints = ''
    const files = {
        'mimetype': [strToU8('application/epub+zip'), { level: 0 }],
        'META-INF/container.xml': strToU8(containerXML),
        'OEBPS/style.css': strToU8('body{line-height:1.7}\n'),
    }
    chapters.forEach((lines, i) => {
        const id = `ch${String(i + 1).padStart(3, '0')}`
        const label = `第 ${i + 1} 部分`
        const body = lines.map(l => `      <p>${escapeHTML(l)}</p>`).join('\n')
        files[`OEBPS/${id}.xhtml`] = strToU8(`<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="zh">
<head><title>${escTitle} — ${escapeHTML(label)}</title>
<link rel="stylesheet" type="text/css" href="style.css"/></head>
<body>
      <h2>${escapeHTML(label)}</h2>
${body}
</body></html>`)
        manifest += `\n<item id="${id}" href="${id}.xhtml" media-type="application/xhtml+xml"/>`
        spine += `\n<itemref idref="${id}"/>`
        navList += `\n      <li><a href="${id}.xhtml">${escapeHTML(label)}</a></li>`
        ncxPoints += `\n    <navPoint id="n${i + 1}" playOrder="${i + 1}">
      <navLabel><text>${escapeHTML(label)}</text></navLabel>
      <content src="${id}.xhtml"/>
    </navPoint>`
    })

    files['OEBPS/content.opf'] = strToU8(`<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid" xml:lang="zh">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
<dc:identifier id="uid">urn:uuid:${uuid()}</dc:identifier>
<dc:title>${escTitle}</dc:title>
<dc:language>zh</dc:language>
<meta property="dcterms:modified">${new Date().toISOString().replace(/\.\d+Z$/, 'Z')}</meta>
</metadata>
<manifest>${manifest}</manifest>
<spine toc="ncx">${spine}</spine>
</package>`)
    files['OEBPS/nav.xhtml'] = strToU8(`<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="zh">
<head><title>目录</title></head>
<body>
<nav epub:type="toc"><h2>目录</h2>
<ol>${navList}
</ol></nav>
</body></html>`)
    files['OEBPS/toc.ncx'] = strToU8(`<?xml version="1.0" encoding="UTF-8"?>
<ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1" xml:lang="zh">
<head><meta name="dtb:uid" content="urn:uuid:sg"/></head>
<docTitle><text>${escTitle}</text></docTitle>
<navMap>${ncxPoints}
</navMap></ncx>`)

    const zipped = zipSync(files, { level: 6 })
    return new File([zipped], title + '.epub', { type: 'application/epub+zip' })
}

/* ================= 导入图书 ================= */
const friendlyError = err => {
    const name = err?.constructor?.name
    if (name === 'UnsupportedTypeError' || /not supported/i.test(err?.message ?? ''))
        return '不支持的格式（带 DRM 保护的亚马逊电子书无法读取）'
    if (name === 'NotFoundError') return '文件不存在'
    if (/UTF|encoding|decode/i.test(err?.message ?? '')) return '文件编码无法识别'
    return err?.message || '未知错误'
}

async function importFiles(fileList) {
    let ok = 0, skipped = 0
    for (const file of fileList) {
        try {
            const ext = fileExt(file.name)
            let bookFile = file
            if (ext === 'txt') bookFile = await txtToEpub(file)
            const book = await makeBook(bookFile)   // 解析一次，读取元数据
            const title = formatLangMap(book.metadata?.title) || basename(file.name)
            const existing = await dbAll()
            if (existing.some(b => b.title === title && b.ext === ext)) {
                skipped++; continue
            }
            let cover = null
            try { cover = (await book.getCover?.()) ?? null } catch (e) {}
            const rec = {
                id: uuid(), fileName: bookFile.name || file.name,
                ext, title,
                author: formatAuthor(book.metadata?.author),
                size: bookFile.size,
                blob: bookFile,
                cover,
                addedAt: Date.now(), lastReadAt: null,
                fraction: null, cfi: null,
            }
            await dbPut(rec)
            ok++
        } catch (err) {
            console.error(err)
            toast(`《${file.name}》导入失败：${friendlyError(err)}`)
        }
    }
    if (ok) {
        toast(`已导入 ${ok} 本书`)
        navigator.storage?.persist?.().catch(() => {})
    } else if (skipped) toast('书架上已有这些书，已跳过')
    await refreshGrid()
    return ok
}

/* ================= 书架 ================= */
let objectUrls = []
async function refreshGrid() {
    const grid = $('#shelf-grid')
    const q = $('#search').value.trim().toLowerCase()
    const books = (await dbAll())
        .filter(b => !q || b.title.toLowerCase().includes(q) || (b.author || '').toLowerCase().includes(q))
        .sort((a, b) => (b.lastReadAt ?? b.addedAt) - (a.lastReadAt ?? a.addedAt))
    objectUrls.forEach(u => URL.revokeObjectURL(u)); objectUrls = []
    grid.textContent = ''
    $('#shelf-empty').classList.toggle('hidden', books.length > 0)
    for (const b of books) {
        const card = document.createElement('div')
        card.className = 'book-card'
        const cover = document.createElement('div')
        cover.className = 'book-cover'
        if (b.cover) {
            const url = URL.createObjectURL(b.cover)
            objectUrls.push(url)
            const img = document.createElement('img')
            img.alt = b.title; img.loading = 'lazy'; img.src = url
            cover.append(img)
        } else {
            const fb = document.createElement('div')
            fb.className = 'cover-fallback'
            fb.innerHTML = `<div class="cf-title">${escapeHTML(b.title)}</div>
<div class="cf-ext">${escapeHTML(b.ext.toUpperCase())}</div>`
            cover.append(fb)
        }
        if (b.fraction != null) {
            const bar = document.createElement('div')
            bar.className = 'card-progress'
            bar.innerHTML = `<div style="width:${Math.round(b.fraction * 100)}%"></div>`
            cover.append(bar)
        }
        cover.addEventListener('click', () => openBook(b.id).catch(e => {
            console.error(e); toast('打开失败：' + friendlyError(e))
        }))
        card.append(cover)

        const menu = document.createElement('button')
        menu.className = 'card-menu'; menu.textContent = '⋯'; menu.title = '删除'
        menu.addEventListener('click', async e => {
            e.stopPropagation()
            if (confirm(`删除《${b.title}》吗？本书文件和阅读进度都会被删除。`)) {
                await dbDelete(b.id); await refreshGrid(); toast('已删除')
            }
        })
        card.append(menu)

        const t = document.createElement('div'); t.className = 'card-title'; t.textContent = b.title
        const s = document.createElement('div'); s.className = 'card-sub'
        s.textContent = (b.author || '佚名') + ' · ' + fmtSize(b.size)
        card.append(t, s)
        grid.append(card)
    }
    updateStorageTip()
}

async function updateStorageTip() {
    try {
        const est = await navigator.storage?.estimate?.()
        if (est?.usage != null) $('#storage-tip').textContent =
            `本机书库已占用 ${fmtSize(est.usage)}${est.quota ? ' / 可用约 ' + fmtSize(est.quota) : ''}。书籍保存在这台设备的浏览器里，删除浏览器数据会一并删除书库。`
    } catch (e) {}
}

/* ================= 阅读器 ================= */
let view = null
let current = null        // 当前书 {id, ...rec}
let saveTimer = null

const contentCSS = () => {
    const t = resolveTheme()
    return `@namespace epub "http://www.idpf.org/2007/ops";
html { color-scheme: ${t.dark ? 'dark' : 'light'}; font-size: ${settings.fontSize}px !important; }
body { background: ${t.bg} !important; color: ${t.fg} !important; font-size: 1em !important; }
a:any-link { color: ${t.link}; }
img, svg { background-color: transparent; }
p, li { line-height: 1.7; }`
}
function applyContentStyles() {
    try {
        view?.renderer?.setStyles?.(contentCSS())
        if (view) $('#reader').style.setProperty('--reader-bg', resolveTheme().bg),
            $('#reader').style.setProperty('--reader-fg', resolveTheme().fg)
    } catch (e) {}
}

async function closeBook() {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null }
    if (current) {
        current.lastReadAt = Date.now()
        await dbPut(current)
    }
    if (view) { try { view.close() } catch (e) {} view.remove(); view = null }
    $('#reader').classList.add('hidden')
    $('#shelf').classList.remove('hidden')
    await refreshGrid()
}

async function openBook(id) {
    const rec = await dbGet(id)
    if (!rec) { toast('找不到这本书'); return }
    await closeBookQuiet()
    current = rec
    $('#shelf').classList.add('hidden')
    $('#reader').classList.remove('hidden', 'chrome-hidden')
    $('#reader-title').textContent = rec.title
    $('#drawer-title').textContent = rec.title
    $('#drawer-author').textContent = rec.author || ''
    $('#chapter-label').textContent = ''
    $('#percent-label').textContent = '0%'
    $('#progress-slider').value = 0

    view = document.createElement('foliate-view')
    view.setAttribute('flow', settings.flow)
    $('#view-host').append(view)

    const file = new File([rec.blob], rec.fileName || (rec.title + '.' + rec.ext),
        { type: rec.blob?.type || 'application/octet-stream' })
    await view.open(file)

    view.addEventListener('relocate', onRelocate)
    view.addEventListener('load', ({ detail: { doc } }) => {
        doc.addEventListener('keydown', handleKeys)
        // 点击事件不会穿透 iframe，需要在内容文档内部监听
        doc.addEventListener('click', e => contentTap(e, doc))
    })
    view.renderer.setStyles?.(contentCSS())
    view.renderer.setAttribute('max-inline-size', '720px')
    buildTOC(view.book.toc ?? [])

    // 恢复进度
    let restored = false
    if (rec.cfi) { try { await view.init({ lastLocation: rec.cfi }); restored = true } catch (e) { console.warn(e) } }
    if (!restored && rec.fraction != null && rec.fraction > 0) {
        try { await view.init({ lastLocation: { fraction: rec.fraction } }); restored = true } catch (e) { console.warn(e) }
    }
    if (!restored) await view.init({})

    // 恢复目录高亮
    if (lastTOCHref) highlightTOC(lastTOCHref)
}

async function closeBookQuiet() {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null }
    if (current && current.id) {
        current.lastReadAt = Date.now()
        await dbPut(current).catch(() => {})
    }
    if (view) { try { view.close() } catch (e) {} view.remove(); view = null }
}

function onRelocate({ detail }) {
    if (!current) return
    const { fraction, cfi, tocItem } = detail
    current.fraction = fraction ?? 0
    if (cfi) current.cfi = cfi
    if (tocItem?.label) { $('#chapter-label').textContent = tocItem.label; highlightTOC(tocItem.href) }
    const pct = Math.round((fraction ?? 0) * 100)
    $('#percent-label').textContent = pct + '%'
    if (document.activeElement !== $('#progress-slider')) $('#progress-slider').value = fraction ?? 0
    if (saveTimer) clearTimeout(saveTimer)
    saveTimer = setTimeout(async () => {
        saveTimer = null
        if (current) { current.lastReadAt = Date.now(); await dbPut(current).catch(() => {}) }
    }, 1200)
    window.__readerState = { title: current.title, fraction: current.fraction, cfi: current.cfi }
}

/* ---------- 目录 ---------- */
let lastTOCHref = null
function buildTOC(items, depth = 0, container = $('#toc-list')) {
    for (const { label, href, subitems } of items) {
        const a = document.createElement(href != null ? 'a' : 'span')
        a.textContent = label || '未命名'
        a.style.paddingInlineStart = `${(depth + 1) * 14 + 8}px`
        if (href != null) {
            a.href = '#'
            a.dataset.href = href
            a.addEventListener('click', async e => {
                e.preventDefault()
                closeDrawer()
                try { await view.goTo(href) } catch (err) { toast('跳转失败') }
            })
        } else a.classList.add('label')
        container.append(a)
        if (subitems?.length) buildTOC(subitems, depth + 1, container)
    }
}
function highlightTOC(href) {
    if (!href) return
    lastTOCHref = href
    for (const a of $('#toc-list').querySelectorAll('a'))
        a.classList.toggle('current', a.dataset.href === href)
}
function openDrawer() { closeSheet(); $('#reader').classList.add('drawer-open'); $('#reader').classList.remove('chrome-hidden') }
function closeDrawer() { $('#reader').classList.remove('drawer-open') }
function openSheet() { closeDrawer(); $('#reader').classList.add('sheet-open'); $('#reader').classList.remove('chrome-hidden'); syncSettingsUI() }
function closeSheet() { $('#reader').classList.remove('sheet-open') }

/* ---------- 翻页 / 事件 ---------- */
function handleKeys(e) {
    if ($('#reader').classList.contains('hidden')) return
    const k = e.key
    if (k === 'ArrowLeft' || k === 'PageUp') view?.goLeft()
    else if (k === 'ArrowRight' || k === 'PageDown' || k === ' ') { e.preventDefault(); view?.goRight() }
    else if (k === 'Escape') {
        if ($('#reader').classList.contains('sheet-open')) closeSheet()
        else if ($('#reader').classList.contains('drawer-open')) closeDrawer()
        else closeBook()
    }
}
function tapZoneAction(xRatio) {
    if (xRatio < 0.28) view?.goLeft()
    else if (xRatio > 0.72) view?.goRight()
    else $('#reader').classList.toggle('chrome-hidden')
}
/* 外层（页面边缘空隙）的点击处理 */
function tapHandler(e) {
    if (e.defaultPrevented) return          // 点击了正文里的链接等
    const sel = view?.renderer?.getContents?.()?.[0]?.doc?.defaultView.getSelection?.()
    if (sel?.toString()) return             // 正在划选文字
    if ($('#reader').classList.contains('drawer-open')) { closeDrawer(); return }
    if ($('#reader').classList.contains('sheet-open')) { closeSheet(); return }
    tapZoneAction(e.clientX / window.innerWidth)
}
/* 正文 iframe 内部的点击处理
 * 注意：分页渲染的 iframe 是一个随翻页横向平移的大画布，
 * clientX 是画布内坐标，必须加上 iframe 在屏幕上的偏移换算成屏幕坐标 */
function contentTap(e, doc) {
    if (e.defaultPrevented) return
    const sel = doc.defaultView?.getSelection?.()
    if (sel?.toString()) return
    if ($('#reader').classList.contains('drawer-open')) { closeDrawer(); return }
    if ($('#reader').classList.contains('sheet-open')) { closeSheet(); return }
    let xRatio
    const frame = doc.defaultView?.frameElement
    if (frame) {
        const rect = frame.getBoundingClientRect()
        xRatio = (rect.left + e.clientX) / window.innerWidth
    } else xRatio = e.clientX / window.innerWidth
    tapZoneAction(xRatio)
}

/* ---------- 设置 UI ---------- */
function syncSettingsUI() {
    $('#font-val').textContent = settings.fontSize + ' px'
    for (const seg of ['theme-seg', 'flow-seg'])
        $('#' + seg).querySelectorAll('button').forEach(b =>
            b.classList.toggle('on', b.dataset.v === settings[seg === 'theme-seg' ? 'theme' : 'flow']))
}
function bindSettings() {
    $('#theme-seg').addEventListener('click', e => {
        const b = e.target.closest('button[data-v]'); if (!b) return
        settings.theme = b.dataset.v; saveSettings(); applyTheme(); syncSettingsUI()
    })
    $('#flow-seg').addEventListener('click', e => {
        const b = e.target.closest('button[data-v]'); if (!b) return
        settings.flow = b.dataset.v; saveSettings(); syncSettingsUI()
        try { view?.renderer?.setAttribute('flow', settings.flow) } catch (e2) {}
    })
    const bump = d => {
        settings.fontSize = Math.min(28, Math.max(12, settings.fontSize + d))
        saveSettings(); applyContentStyles(); syncSettingsUI()
    }
    $('#font-inc').addEventListener('click', () => bump(1))
    $('#font-dec').addEventListener('click', () => bump(-1))
}

/* ================= PWA ================= */
// 页面关闭时立即落盘进度（避免防抖丢最后一次）
addEventListener('pagehide', () => {
    if (current && saveTimer) {
        clearTimeout(saveTimer); saveTimer = null
        current.lastReadAt = Date.now()
        dbPut(current).catch(() => {})
    }
})
if ('serviceWorker' in navigator)
    addEventListener('load', () =>
        navigator.serviceWorker.register('sw.js').catch(e => console.warn('SW 注册失败', e)))

/* ================= 启动 ================= */
async function main() {
    db = await openDB()
    applyTheme()
    bindSettings()
    await refreshGrid()

    // 事件绑定
    const input = $('#file-input')
    $('#import-btn').addEventListener('click', () => input.click())
    input.addEventListener('change', () => { importFiles([...input.files]); input.value = '' })
    $('#search').addEventListener('input', refreshGrid)
    $('#back-btn').addEventListener('click', closeBook)
    $('#toc-btn').addEventListener('click', openDrawer)
    $('#settings-btn').addEventListener('click', openSheet)
    $('#drawer-mask').addEventListener('click', closeDrawer)
    $('#sheet-mask').addEventListener('click', closeSheet)
    $('#progress-slider').addEventListener('input', e =>
        view?.goToFraction(parseFloat(e.target.value)))
    $('#view-host').addEventListener('click', tapHandler)
    addEventListener('keydown', handleKeys)
    matchMedia('(prefers-color-scheme: dark)').addEventListener('change', applyTheme)

    // 拖放导入（桌面端）
    const showDrop = e => { e.preventDefault(); }
    addEventListener('dragover', showDrop)
    addEventListener('drop', e => {
        e.preventDefault()
        const files = [...e.dataTransfer.files]
        if (files.length) importFiles(files)
    })

    // 测试钩子：?file=相对路径 导入并打开
    const params = new URLSearchParams(location.search)
    const url = params.get('file')
    if (url) {
        try {
            const res = await fetch(url, { cache: 'reload' })
            const name = decodeURIComponent(url.split('/').pop())
            const f = new File([await res.blob()], name)
            await importFiles([f])
            const books = await dbAll()
            const target = books.find(b => b.size === f.size)   // 原样导入的书
                ?? books.find(b => b.title === basename(name))  // txt 转换后大小变化，按书名匹配
                ?? books[0]
            if (target) await openBook(target.id)
        } catch (e) { console.error(e); toast('从链接导入失败') }
    }

    // 供自动化测试使用
    window.__reader = { importFiles, openBook, refreshGrid, dbAll }
}
main().catch(e => { console.error(e); toast('初始化失败：' + friendlyError(e)) })
