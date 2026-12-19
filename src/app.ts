import express from "express";
import cors from "cors";
import { errorHandler } from "./lib/errors.js";
import { checkOrigin } from "./lib/origin.js";
import { sessionMiddleware } from "./lib/session.js";
import { userRouter } from "./features/user/controller.js";
import { tagRouter } from "./features/tag/controller.js";
import { notificationRouter } from "./features/notification/controller.js";
import { projectRouter } from "./features/project/controller.js";
import { recruitmentRouter } from "./features/recruitment/controller.js";
import { applicationRouter } from "./features/application/controller.js";
import { chatRouter } from "./features/chat/controller.js";

export const CLIENT_ORIGIN = process.env["CLIENT_ORIGIN"] ?? "http://localhost:3000";

export const app = express();

app.use(cors({ origin: CLIENT_ORIGIN, credentials: true }));
app.use(checkOrigin(CLIENT_ORIGIN));
app.use(express.json());
app.use(sessionMiddleware);

app.get("/health", (_req, res) => {
  res.json({ ok: true });
});

app.use("/users", userRouter);
app.use("/tags", tagRouter);
app.use("/notifications", notificationRouter);
app.use("/projects", projectRouter);
app.use("/recruitments", recruitmentRouter);
app.use("/applications", applicationRouter);
app.use("/chats", chatRouter);

app.use(errorHandler);
