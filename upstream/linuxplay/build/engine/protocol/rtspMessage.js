"use strict";
/**
 * rtspMessage — RTSP/HTTP-style request framing for the CarPlay control channel.
 *
 * The control connection on TCP :7000 speaks a text request line + headers +
 * optional binary-plist body, same framing as RTSP and HTTP share. This parses
 * incoming requests incrementally and builds responses. Encryption (once the
 * handshake completes) wraps this framing in a separate layer.
 */
Object.defineProperty(exports, "__esModule", { value: true });
exports.parseMessages = parseMessages;
exports.buildResponse = buildResponse;
const HEADER_END = Buffer.from('\r\n\r\n');
/**
 * Parse as many complete messages as are buffered. Returns the parsed messages
 * and the unconsumed remainder (a partial message still being received).
 */
function parseMessages(buf) {
    const messages = [];
    let offset = 0;
    while (offset < buf.length) {
        const headerEnd = buf.indexOf(HEADER_END, offset);
        if (headerEnd === -1) {
            if (buf.length - offset > 65536)
                throw new Error('RTSP header too large');
            break;
        }
        if (headerEnd - offset > 65536)
            throw new Error('RTSP header too large');
        const headerText = buf.toString('ascii', offset, headerEnd);
        const lines = headerText.split('\r\n');
        const requestLine = lines.shift();
        const [method, path, protocol] = requestLine.split(' ');
        const headers = {};
        for (const line of lines) {
            const idx = line.indexOf(':');
            if (idx === -1)
                continue;
            headers[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
        }
        const bodyStart = headerEnd + HEADER_END.length;
        const rawLength = headers['content-length'] ?? '0';
        if (!/^\d+$/.test(rawLength))
            throw new Error('Invalid RTSP Content-Length');
        const contentLength = Number(rawLength);
        if (!Number.isSafeInteger(contentLength) || contentLength > 8 * 1024 * 1024)
            throw new Error('RTSP body too large');
        const bodyEnd = bodyStart + contentLength;
        if (bodyEnd > buf.length)
            break; // body not fully received yet
        messages.push({
            method,
            path: path ?? '',
            protocol: protocol ?? 'RTSP/1.0',
            headers,
            body: Buffer.from(buf.subarray(bodyStart, bodyEnd))
        });
        offset = bodyEnd;
    }
    return { messages, rest: Buffer.from(buf.subarray(offset)) };
}
const STATUS_TEXT = {
    200: 'OK',
    400: 'Bad Request',
    404: 'Not Found',
    500: 'Internal Server Error'
};
/** Build a response, echoing the request protocol and its CSeq. */
function buildResponse(req, res) {
    const protocol = res.protocol ?? req.protocol;
    const status = res.status ?? 200;
    const statusText = res.statusText ?? STATUS_TEXT[status] ?? 'OK';
    const body = res.body ?? Buffer.alloc(0);
    const headers = { ...res.headers };
    if (req.headers.cseq != null)
        headers.CSeq = req.headers.cseq;
    headers['Content-Length'] = String(body.length);
    const head = `${protocol} ${status} ${statusText}\r\n` +
        Object.entries(headers)
            .map(([k, v]) => `${k}: ${v}\r\n`)
            .join('') +
        '\r\n';
    return Buffer.concat([Buffer.from(head, 'ascii'), body]);
}
