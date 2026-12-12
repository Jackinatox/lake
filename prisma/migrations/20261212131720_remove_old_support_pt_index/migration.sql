/*
  Warnings:

  - You are about to drop the `SupportTicket` table. If the table is not empty, all the data it contains will be lost.

*/
-- DropForeignKey
ALTER TABLE "SupportTicket" DROP CONSTRAINT "SupportTicket_userId_fkey";

-- DropTable
DROP TABLE "SupportTicket";

-- DropEnum
DROP TYPE "TicketStatus";

-- CreateIndex
CREATE INDEX "GameServer_ptServerId_idx" ON "GameServer"("ptServerId");
