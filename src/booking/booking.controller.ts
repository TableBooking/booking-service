import { Body, Controller, Get, Headers, HttpCode, Param, ParseUUIDPipe, Post, Query, Req, UseGuards } from '@nestjs/common';
import { AuthenticatedRequest, JwtGuard } from '../common/auth';
import { BookingService } from './booking.service';
import { BookingQueryDto, CancelDto, CreateBookingDto } from './dto';

@Controller('api/bookings')
@UseGuards(JwtGuard)
export class BookingController {
  constructor(private readonly bookings: BookingService) {}

  @Post() @HttpCode(202)
  create(@Req() request: AuthenticatedRequest, @Body() dto: CreateBookingDto, @Headers('idempotency-key') key?: string) {
    return this.bookings.create(request.user, dto, key, request.correlationId);
  }

  @Get('mine')
  mine(@Req() request: AuthenticatedRequest, @Query() query: BookingQueryDto) {
    return this.bookings.mine(request.user, query);
  }

  @Get('commands/:commandId')
  command(@Req() request: AuthenticatedRequest, @Param('commandId', new ParseUUIDPipe()) commandId: string) {
    return this.bookings.command(request.user, commandId);
  }

  @Get(':id')
  detail(@Req() request: AuthenticatedRequest, @Param('id', new ParseUUIDPipe()) id: string) {
    return this.bookings.detail(request.user, id);
  }

  @Post(':id/cancellation-requests') @HttpCode(202)
  cancel(@Req() request: AuthenticatedRequest, @Param('id', new ParseUUIDPipe()) id: string, @Body() dto: CancelDto) {
    return this.bookings.cancel(request.user, id, dto, request.correlationId);
  }
}
