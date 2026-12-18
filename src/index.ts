import { createServer } from "node:http";
import { app, CLIENT_ORIGIN } from "./app.js";
import { processExpiredOffers } from "./features/application/service.js";
import { io } from "./lib/socket.js";

const httpServer = createServer(app);
io.attach(httpServer, { cors: { origin: CLIENT_ORIGIN, credentials: true } });

const PORT = Number(process.env["PORT"] ?? 8080);
httpServer.listen(PORT, () => {
  console.log(`listening on http://localhost:${PORT}`);
});

// 합류 제안 응답 기한(24시간)이 지난 제안을 1분마다 정리해 다음 예비 합격자에게 차례를 넘긴다.
// 조회할 때도 같은 처리를 하므로 타이머는 아무도 화면을 열지 않을 때 늦지 않게 하는 역할이다
const OFFER_SWEEP_MS = 60 * 1000;
setInterval(() => {
  processExpiredOffers().catch((err) => console.error("합류 제안 만료 처리 실패", err));
}, OFFER_SWEEP_MS);
