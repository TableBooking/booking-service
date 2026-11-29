import { Transform } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, ArrayUnique, IsArray, IsIn, IsInt, IsString, Matches, Max, MaxLength, Min, ValidateIf } from 'class-validator';
import { BookingState, STATES } from './types';

const present = (_object: unknown, value: unknown) => value !== undefined;
const queryInteger = ({ value }: { value: unknown }) => typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : Number.NaN;

export class CreateBookingDto {
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}-(lunch|dinner)$/)
  slotId!: string;

  @IsInt() @Min(1) @Max(12)
  partySize!: number;

  @ValidateIf(present) @IsString()
  note?: string;

  @ValidateIf(present) @IsString() @MaxLength(30)
  contactPhone?: string;

  @ValidateIf(present) @IsArray() @ArrayMinSize(1) @ArrayMaxSize(12) @ArrayUnique()
  @IsString({ each: true }) @Matches(/\S/, { each: true }) @MaxLength(200, { each: true })
  requestedTableIds?: string[];
}

export class CancelDto {
  @ValidateIf(present) @IsString()
  reason?: string;
}

export class BookingQueryDto {
  @ValidateIf(present) @IsIn(STATES)
  state?: BookingState;

  @Transform(queryInteger) @IsInt() @Min(1) @Max(2_147_483_647)
  page = 1;

  @Transform(queryInteger) @IsInt() @Min(1) @Max(100)
  limit = 20;
}
