import { type IncomingMessage, ServerResponse } from "node:http";
import express, { type NextFunction, type Request, type Response } from "express";
import session from "express-session";

const SESSION_SECRET = process.env["SESSION_SECRET"];
if (!SESSION_SECRET) throw new Error("SESSION_SECRET is not set");

/**
 * 로그인 세션 장치. 일반 요청(app.ts)과 실시간 통로(socket.io)가 같은 것을 써야 같은 로그인 정보를 읽는다
 * @example app.use(sessionMiddleware);
 */
export const sessionMiddleware = session({
  name: "sid",
  secret: SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  cookie: { httpOnly: true, sameSite: "lax", maxAge: 1000 * 60 * 60 * 24 * 7 },
});

// 실시간 통로 요청에 같은 세션 장치를 적용하는 작은 express 앱. express 앱은 node의 요청 객체를 그대로 받는다
const sessionReader = express();
const waiting = new WeakMap<object, (userId: string | undefined) => void>();
sessionReader.use(sessionMiddleware);
sessionReader.use((req: Request, _res: Response, _next: NextFunction) => {
  waiting.get(req)?.(req.session.userId);
});
sessionReader.use((_err: unknown, req: Request, _res: Response, _next: NextFunction) => {
  waiting.get(req)?.(undefined);
});

/**
 * 실시간 통로(socket.io) 연결 요청의 세션에서 로그인 사용자 id를 읽는다. 로그인하지 않았거나 세션이 없으면 undefined
 * @example const userId = await readSessionUserId(socket.request);
 */
export const readSessionUserId = (req: IncomingMessage) =>
  new Promise<string | undefined>((resolve) => {
    waiting.set(req, (userId) => {
      waiting.delete(req);
      resolve(userId);
    });
    sessionReader(req, new ServerResponse(req));
  });
