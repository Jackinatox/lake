'use server';

import { z } from 'zod';
import prisma from '@/lib/prisma';
import { requireAdmin } from '@/lib/auth/requireAdmin';

const emailIdSchema = z.number().int().positive();

/** The stored HTML body of one email, loaded when an admin expands its row. */
export async function getAdminEmailHtml(emailId: number): Promise<string | null> {
    await requireAdmin();
    const id = emailIdSchema.parse(emailId);
    const email = await prisma.email.findUnique({ where: { id }, select: { html: true } });
    return email?.html ?? null;
}
