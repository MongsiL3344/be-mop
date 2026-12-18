import { Router } from "express";
import { requireLogin } from "../../lib/auth.js";
import { createApplicationSchema, listMyApplicationsQuerySchema } from "./dto/request.js";
import { createApplication, listMyApplications } from "./service.js";

export const applicationRouter = Router();

applicationRouter.post("/", requireLogin, async (req, res) => {
  res.status(201).json(await createApplication(req.userId, createApplicationSchema.parse(req.body)));
});

// 로그인한 본인의 지원 내역
applicationRouter.get("/me", requireLogin, async (req, res) => {
  res.json(await listMyApplications(req.userId, listMyApplicationsQuerySchema.parse(req.query)));
});
