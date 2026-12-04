import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class RespondToViewingInviteDto {
  @ApiProperty({ enum: ['attending', 'reschedule', 'cancel'] })
  @IsIn(['attending', 'reschedule', 'cancel'])
  action!: 'attending' | 'reschedule' | 'cancel';

  @ApiPropertyOptional({ description: 'New date, YYYY-MM-DD (reschedule only)' })
  @IsOptional()
  @IsString()
  @MaxLength(10)
  proposedDate?: string;

  @ApiPropertyOptional({ description: 'New time, HH:MM (reschedule only)' })
  @IsOptional()
  @IsString()
  @MaxLength(5)
  proposedTime?: string;

  @ApiPropertyOptional({ description: 'Optional note to the landlord or agent' })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  message?: string;
}
