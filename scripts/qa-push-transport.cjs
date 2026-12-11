// Loaded only by the isolated browser QA server. Never use in deployment.
/* eslint-disable @typescript-eslint/no-require-imports */
const https = require("node:https");
const net = require("node:net");
const { EventEmitter } = require("node:events");

const database = new URL(process.env.DATABASE_URL);
const failureMode = process.env.JWS_QA_TRANSPORT_FAILURES === "1";
const validSms = failureMode
  ? process.env.SMS_NOTIFICATIONS_ENABLED === "true" && process.env.TEXTLK_API_TOKEN === "qa-fake-token" && process.env.TEXTLK_SENDER_ID === "QA"
  : process.env.SMS_NOTIFICATIONS_ENABLED === "false";
const validSmtp = failureMode
  ? process.env.SMTP_HOST === "127.0.0.1" && process.env.SMTP_PORT === "33258" && process.env.SMTP_SECURE === "false"
  : process.env.SMTP_HOST !== undefined && !process.env.SMTP_HOST.trim();
if (database.hostname !== "127.0.0.1" || database.pathname !== "/jws_push_qa"
  || !validSms || !validSmtp) {
  throw new Error("Refusing to start Web Push QA without its isolated database and disabled paid transports");
}

const originalFetch = globalThis.fetch;
globalThis.fetch = function (input, init) {
  const url = input instanceof Request ? input.url : String(input);
  if (url.startsWith("https://app.text.lk/")) {
    console.log("[qa] simulated SMS HTTP 402");
    return Promise.resolve(new Response(null, { status: 402 }));
  }
  return originalFetch(input, init);
};

if (failureMode) {
  net.createServer((socket) => {
    console.log("[qa] simulated SMTP 421");
    socket.end("421 QA SMTP unavailable\r\n");
  }).listen(33258, "127.0.0.1");
}

const request = https.request;
https.request = function (options, ...args) {
  const isPush = Object.keys(options?.headers ?? {}).some((name) => name.toLowerCase() === "crypto-key")
    || /^(vapid|webpush) /i.test(options?.headers?.Authorization ?? "")
    || options?.hostname === "fcm.googleapis.com";
  if (!isPush) return request.call(this, options, ...args);
  const callback = args[0];
  if (options.hostname !== "fcm.googleapis.com" || !options.path?.startsWith("/fcm/send/jws-qa-")) {
    throw Error("Unexpected Web Push endpoint during QA");
  }
  const client = new EventEmitter();
  client.setTimeout = () => client;
  client.write = () => true;
  client.end = () => {
    queueMicrotask(() => {
      const statusCode = options.path.endsWith("-expired") ? 410 : 201;
      if (statusCode === 410) console.log("[qa] simulated push HTTP 410");
      const response = Object.assign(new EventEmitter(), { statusCode, headers: {} });
      callback(response);
      response.emit("end");
    });
  };
  return client;
};
