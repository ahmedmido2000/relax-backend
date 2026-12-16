import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsInt, IsOptional, Max, Min } from 'class-validator';
import type { Response } from 'express';

/** Largest page an admin list returns (also the default, so older callers keep their behaviour). */
export const LIST_MAX = 200;
export const TOTAL_HEADER = 'X-Total-Count';

/** Offset paging for admin lists. The total row count is sent in the X-Total-Count response header. */
export class PageQueryDto {
  @ApiPropertyOptional({ minimum: 0, default: 0 }) @IsOptional() @Type(() => Number) @IsInt() @Min(0) @Max(1_000_000) offset?: number;
  @ApiPropertyOptional({ minimum: 1, maximum: LIST_MAX, default: LIST_MAX }) @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(LIST_MAX) limit?: number;
}

export const pageArgs = (q: PageQueryDto) => ({ skip: q.offset ?? 0, take: q.limit ?? LIST_MAX });

export function setTotal(res: Response, total: number): void {
  res.setHeader(TOTAL_HEADER, String(total));
}
