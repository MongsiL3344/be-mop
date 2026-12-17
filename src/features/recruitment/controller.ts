import { Router } from "express";
import { requireLogin } from "../../lib/auth.js";
import { createRecruitmentSchema, recruitmentIdParamSchema } from "./dto/request.js";
import { createRecruitment, getRecruitment } from "./service.js";

export const recruitmentRouter = Router();

recruitmentRouter.post("/", requireLogin, async (req, res) => {
  res.status(201).json(await createRecruitment(req.userId, createRecruitmentSchema.parse(req.body)));
});

// 비로그인 포함 누구나 조회
recruitmentRouter.get("/:id", async (req, res) => {
  const { id } = recruitmentIdParamSchema.parse(req.params);
  res.json(await getRecruitment(id));
});
