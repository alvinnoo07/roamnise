"use strict";

const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

const ROOT = __dirname;
const DATA_DIRECTORY = path.join(ROOT, "data");
const STORE_PATH = path.join(DATA_DIRECTORY, "discussions.json");
const PORT = Number(process.env.PORT) || 3000;
const MAX_MESSAGES = 100;
const MAX_REQUEST_BYTES = 4096;
const RATE_LIMIT_MS = 8000;
const recentPosts = new Map();

let messages = [];
let mutationQueue = Promise.resolve();

const CONTENT_TYPES = {
    ".css": "text/css; charset=utf-8",
    ".html": "text/html; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".mp3": "audio/mpeg",
    ".png": "image/png",
    ".svg": "image/svg+xml",
    ".webp": "image/webp"
};

class HttpError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

function setCommonHeaders(response) {
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    response.setHeader("X-Frame-Options", "DENY");
    response.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
}

function sendJson(response, status, payload) {
    const body = JSON.stringify(payload);
    response.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Length": Buffer.byteLength(body)
    });
    response.end(body);
}

function cleanText(value, { keepLineBreaks = false } = {}) {
    if (typeof value !== "string") return "";
    const withoutControls = keepLineBreaks
        ? value.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000B-\u001F\u007F]/g, "")
        : value.replace(/[\u0000-\u001F\u007F]/g, " ");
    return withoutControls.normalize("NFKC").trim();
}

async function readJsonBody(request) {
    if (!request.headers["content-type"]?.toLowerCase().includes("application/json")) {
        throw new HttpError(415, "Kirim pesan dalam format JSON.");
    }

    const chunks = [];
    let byteLength = 0;
    for await (const chunk of request) {
        byteLength += chunk.length;
        if (byteLength > MAX_REQUEST_BYTES) {
            throw new HttpError(413, "Pesan terlalu besar untuk dikirim.");
        }
        chunks.push(chunk);
    }

    try {
        return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
        throw new HttpError(400, "Isi pesan tidak terbaca.");
    }
}

function getClientKey(request) {
    // Use the direct connection address so an untrusted forwarded header cannot bypass the limit.
    return request.socket.remoteAddress || "unknown";
}

function checkRateLimit(request) {
    const now = Date.now();
    for (const [address, sentAt] of recentPosts) {
        if (now - sentAt > 60_000) recentPosts.delete(address);
    }

    const clientKey = getClientKey(request);
    const previousPost = recentPosts.get(clientKey);
    if (previousPost && now - previousPost < RATE_LIMIT_MS) {
        throw new HttpError(429, "Tunggu sebentar sebelum mengirim obrolan lagi.");
    }
    if (recentPosts.size > 1000) recentPosts.delete(recentPosts.keys().next().value);
    recentPosts.set(clientKey, now);
}

async function persistMessages(nextMessages) {
    await fs.promises.mkdir(DATA_DIRECTORY, { recursive: true });
    const temporaryPath = `${STORE_PATH}.${process.pid}.${randomUUID()}.tmp`;
    try {
        await fs.promises.writeFile(temporaryPath, `${JSON.stringify(nextMessages, null, 2)}\n`, "utf8");
        await fs.promises.rename(temporaryPath, STORE_PATH);
    } catch (error) {
        await fs.promises.rm(temporaryPath, { force: true }).catch(() => {});
        throw error;
    }
}

function saveMessage(message) {
    const operation = mutationQueue.then(async () => {
        const nextMessages = [...messages, message].slice(-MAX_MESSAGES);
        await persistMessages(nextMessages);
        messages = nextMessages;
    });
    mutationQueue = operation.catch(() => {});
    return operation;
}

async function handleApi(request, response, pathname) {
    if (pathname === "/api/health" && request.method === "GET") {
        sendJson(response, 200, { ok: true });
        return;
    }

    if (pathname !== "/api/discussions") {
        sendJson(response, 404, { error: "Rute API tidak ditemukan." });
        return;
    }

    if (request.method === "GET") {
        sendJson(response, 200, {
            count: messages.length,
            messages: messages.slice(-50).reverse()
        });
        return;
    }

    if (request.method !== "POST") {
        response.setHeader("Allow", "GET, POST");
        sendJson(response, 405, { error: "Metode permintaan tidak didukung." });
        return;
    }

    checkRateLimit(request);
    const body = await readJsonBody(request);
    const author = cleanText(body?.author);
    const messageText = cleanText(body?.message, { keepLineBreaks: true });
    if (!author || Array.from(author).length > 24) {
        throw new HttpError(400, "Nama panggilan wajib diisi (maksimal 24 karakter).");
    }
    if (!messageText || Array.from(messageText).length > 400) {
        throw new HttpError(400, "Pesan wajib diisi (maksimal 400 karakter).");
    }

    const message = {
        id: randomUUID(),
        author,
        message: messageText,
        createdAt: new Date().toISOString()
    };
    await saveMessage(message);
    sendJson(response, 201, { message });
}

function getStaticFile(pathname) {
    let decodedPath;
    try {
        decodedPath = decodeURIComponent(pathname);
    } catch {
        throw new HttpError(400, "Alamat halaman tidak valid.");
    }

    const normalizedUrlPath = path.posix.normalize(`/${decodedPath.replace(/\\/g, "/")}`);
    const relativeUrlPath = normalizedUrlPath.replace(/^\/+/, "") || "index.html";
    if (relativeUrlPath.split("/").some((part) => !part || part.startsWith("."))) {
        throw new HttpError(404, "Halaman tidak ditemukan.");
    }

    const filePath = path.resolve(ROOT, relativeUrlPath);
    const relativePath = path.relative(ROOT, filePath);
    if (relativePath.startsWith("..") || path.isAbsolute(relativePath)) {
        throw new HttpError(404, "Halaman tidak ditemukan.");
    }

    const isRootPage = ["index.html", "style.css", "script.js"].includes(relativePath.toLowerCase());
    const isAsset = relativePath.toLowerCase().startsWith(`assets${path.sep}`);
    const extension = path.extname(filePath).toLowerCase();
    if ((!isRootPage && !isAsset) || !CONTENT_TYPES[extension]) {
        throw new HttpError(404, "Halaman tidak ditemukan.");
    }
    return filePath;
}

async function serveStatic(request, response, pathname) {
    const filePath = getStaticFile(pathname);
    let stats;
    try {
        stats = await fs.promises.stat(filePath);
    } catch {
        throw new HttpError(404, "Halaman tidak ditemukan.");
    }
    if (!stats.isFile()) throw new HttpError(404, "Halaman tidak ditemukan.");

    const headers = {
        "Content-Type": CONTENT_TYPES[path.extname(filePath).toLowerCase()],
        "Cache-Control": "no-cache",
        "Accept-Ranges": "bytes",
        "Content-Length": stats.size
    };
    let start = 0;
    let end = stats.size - 1;
    const range = request.headers.range?.match(/^bytes=(\d*)-(\d*)$/);
    if (range) {
        if (stats.size === 0) {
            response.writeHead(416, { "Content-Range": "bytes */0" });
            response.end();
            return;
        }
        if (range[1]) {
            start = Number(range[1]);
            end = range[2] ? Number(range[2]) : end;
        } else {
            const suffixLength = Number(range[2]);
            start = Math.max(0, stats.size - suffixLength);
        }
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= stats.size) {
            response.writeHead(416, { "Content-Range": `bytes */${stats.size}` });
            response.end();
            return;
        }
        end = Math.min(end, stats.size - 1);
        headers["Content-Range"] = `bytes ${start}-${end}/${stats.size}`;
        headers["Content-Length"] = end - start + 1;
        response.writeHead(206, headers);
    } else {
        response.writeHead(200, headers);
    }

    if (request.method === "HEAD") {
        response.end();
        return;
    }

    const stream = fs.createReadStream(filePath, { start, end });
    stream.on("error", () => response.destroy());
    stream.pipe(response);
}

async function loadMessages() {
    await fs.promises.mkdir(DATA_DIRECTORY, { recursive: true });
    try {
        const stored = JSON.parse(await fs.promises.readFile(STORE_PATH, "utf8"));
        if (!Array.isArray(stored)) throw new Error("Format data diskusi tidak valid.");
        messages = stored
            .filter((entry) => entry && typeof entry.id === "string" && typeof entry.author === "string" && typeof entry.message === "string" && typeof entry.createdAt === "string")
            .slice(-MAX_MESSAGES);
    } catch (error) {
        if (error.code !== "ENOENT") throw error;
    }
}

async function start() {
    await loadMessages();
    const server = http.createServer(async (request, response) => {
        setCommonHeaders(response);
        try {
            const url = new URL(request.url, "http://localhost");
            if (url.pathname.startsWith("/api/")) {
                await handleApi(request, response, url.pathname);
                return;
            }
            if (request.method !== "GET" && request.method !== "HEAD") {
                response.setHeader("Allow", "GET, HEAD");
                throw new HttpError(405, "Metode permintaan tidak didukung.");
            }
            await serveStatic(request, response, url.pathname);
        } catch (error) {
            if (response.headersSent) {
                response.destroy();
                return;
            }
            const status = error instanceof HttpError ? error.status : 500;
            const message = status === 500 ? "Terjadi kendala di server. Coba lagi sebentar." : error.message;
            if (status === 500) console.error("Request error:", error);
            sendJson(response, status, { error: message });
        }
    });

    server.listen(PORT, "0.0.0.0", () => {
        console.log(`Roamwise siap di http://localhost:${PORT}`);
        console.log(`Menyimpan diskusi di ${STORE_PATH}`);
    });
}

start().catch((error) => {
    console.error("Server Roamwise tidak bisa dimulai:", error);
    process.exitCode = 1;
});
