import { Body, Controller, Get, HttpCode, Logger, Param, Post } from '@nestjs/common';
import { ApiOperation, ApiParam, ApiResponse, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { ViewingRequestService } from '../services/viewing-request.service';
import { EventsService } from '../services/events.service';
import { RespondToViewingInviteDto } from '../dto/viewing-invite.dto';

/**
 * Public endpoints behind the link in a viewing email. The token is the only
 * credential, so a tenant can act on the viewing before creating an account.
 */
@ApiTags('Viewing Invites')
@Controller('viewing-invites')
export class ViewingInviteController {
  private readonly logger = new Logger(ViewingInviteController.name);

  constructor(
    private readonly viewingRequestService: ViewingRequestService,
    private readonly eventsService: EventsService,
  ) {}

  @Get(':token')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @ApiOperation({ summary: 'Viewing details for the tenant link (no account needed)' })
  @ApiParam({ name: 'token', description: 'Token from the viewing email' })
  @ApiResponse({ status: 200, description: 'Viewing summary without contact details' })
  @ApiResponse({ status: 404, description: 'Link not valid' })
  @ApiResponse({ status: 410, description: 'Link expired' })
  async getInvite(@Param('token') token: string) {
    return this.viewingRequestService.getByInviteToken(token);
  }

  @Post(':token/respond')
  @HttpCode(200)
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @ApiOperation({ summary: 'Tenant confirms, asks to reschedule or cancels (no account needed)' })
  @ApiParam({ name: 'token', description: 'Token from the viewing email' })
  @ApiResponse({ status: 200, description: 'Updated viewing summary' })
  async respond(@Param('token') token: string, @Body() body: RespondToViewingInviteDto) {
    const { viewing, notify } = await this.viewingRequestService.respondToInvite(token, body);
    this.logger.log(`[respond] viewing=${notify.viewingId} action=${notify.action}`);

    // Tell the landlord's open dashboard straight away.
    this.eventsService.emit({
      type: 'viewing_updated',
      userId: notify.landlordId || undefined,
      targetEmail: notify.managerEmail || undefined,
      data: {
        id: notify.viewingId,
        status: viewing.status,
        tenantResponse: viewing.tenantResponse,
        rescheduleRequest: viewing.rescheduleRequest,
        updatedBy: 'tenant-link',
      },
    });

    return viewing;
  }
}
