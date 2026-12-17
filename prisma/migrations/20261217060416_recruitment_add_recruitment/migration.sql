-- CreateTable
CREATE TABLE "recruitments" (
    "id" TEXT NOT NULL,
    "project_id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "description" TEXT NOT NULL,
    "view_count" INTEGER NOT NULL DEFAULT 0,
    "bumped_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "closed_at" TIMESTAMP(3),
    "deleted_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "recruitments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "recruitment_positions" (
    "recruitment_id" TEXT NOT NULL,
    "project_position_id" TEXT NOT NULL,
    "count" INTEGER NOT NULL,

    CONSTRAINT "recruitment_positions_pkey" PRIMARY KEY ("recruitment_id","project_position_id")
);

-- CreateIndex
CREATE UNIQUE INDEX "recruitments_project_id_key" ON "recruitments"("project_id") WHERE ("closed_at" IS NULL AND "deleted_at" IS NULL);

-- AddForeignKey
ALTER TABLE "recruitments" ADD CONSTRAINT "recruitments_project_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "recruitment_positions" ADD CONSTRAINT "recruitment_positions_recruitment_id_fkey" FOREIGN KEY ("recruitment_id") REFERENCES "recruitments"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "recruitment_positions" ADD CONSTRAINT "recruitment_positions_project_position_id_fkey" FOREIGN KEY ("project_position_id") REFERENCES "project_positions"("id") ON DELETE CASCADE ON UPDATE CASCADE;
