import { Router } from "express";
import { requireLogin } from "../../lib/auth.js";
import {
  createRecruitmentSchema,
  listRecruitmentsQuerySchema,
  recruitmentIdParamSchema,
  updateRecruitmentSchema,
} from "./dto/request.js";
import { createRecruitment, deleteRecruitment, getRecruitment, listRecruitments, updateRecruitment } from "./service.js";

export const recruitmentRouter = Router();

recruitmentRouter.post("/", requireLogin, async (req, res) => {
  res.status(201).json(await createRecruitment(req.userId, createRecruitmentSchema.parse(req.body)));
});

// 비로그인 포함 누구나 조회. 최신순
recruitmentRouter.get("/", async (req, res) => {
  res.json(await listRecruitments(listRecruitmentsQuerySchema.parse(req.query)));
});

// 비로그인 포함 누구나 조회
recruitmentRouter.get("/:id", async (req, res) => {
  const { id } = recruitmentIdParamSchema.parse(req.params);
  res.json(await getRecruitment(id));
});

recruitmentRouter.patch("/:id", requireLogin, async (req, res) => {
  const { id } = recruitmentIdParamSchema.parse(req.params);
  res.json(await updateRecruitment(req.userId, id, updateRecruitmentSchema.parse(req.body)));
});

recruitmentRouter.delete("/:id", requireLogin, async (req, res) => {
  const { id } = recruitmentIdParamSchema.parse(req.params);
  await deleteRecruitment(req.userId, id);
  res.status(204).end();
});
