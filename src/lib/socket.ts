import { type DefaultEventsMap, Server } from "socket.io";

// 연결마다 서버가 기억하는 값. userId = 연결할 때 세션으로 확인한 로그인 사용자 id
type SocketData = { userId?: string };

/**
 * 공유 socket.io 서버. 순환의존 방지를 위해 http 서버 없이 만들고 index.ts에서 attach
 * @example io.to(roomId).emit("message", payload);
 */
export const io = new Server<DefaultEventsMap, DefaultEventsMap, DefaultEventsMap, SocketData>();

/**
 * 사용자별 채널 이름. 로그인한 연결은 모두 자기 채널에 들어가 있어 그 사람에게만 보낼 때 쓴다
 * @example io.to(userChannel(userId)).emit("notification:new", payload);
 */
export const userChannel = (userId: string) => `user:${userId}`;
