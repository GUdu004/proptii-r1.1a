import { Controller, Get, Post, Patch, Delete, Param, Body, Query, UseGuards, HttpCode, Req, NotFoundException, Sse, MessageEvent, Logger, UnauthorizedException } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse, ApiBearerAuth, ApiParam } from '@nestjs/swagger';
import { Observable } from 'rxjs';
import { SkipThrottle } from '@nestjs/throttler';
import { CommunicationService } from '../services/communication.service';
import { EventsService } from '../services/events.service';
import { FirebaseAuthGuard } from '../guards/firebase-auth.guard';
import { randomUUID } from 'crypto';
import { setSseTicket, getSseTicketInfo, deleteSseTicket } from '../utils/sse-tickets';
import { SendMessageDto, EditMessageDto } from '../dto/message.dto';


@ApiTags('Communication')
@ApiBearerAuth('bearer')
@Controller('communication')
@UseGuards(FirebaseAuthGuard)
export class CommunicationController {
  private readonly logger = new Logger(CommunicationController.name);

  constructor(
    private readonly communicationService: CommunicationService,
    private readonly eventsService: EventsService,
  ) {}

  // ── SSE ticket exchange — call with Bearer token, get back a 60s opaque ticket
  @Post('sse-ticket')
  @HttpCode(200)
  @SkipThrottle()
  @ApiOperation({ summary: 'Exchange Bearer token for a short-lived SSE ticket' })
  @ApiResponse({ status: 200, description: 'One-time SSE ticket valid for 60 seconds' })
  async issueSseTicket(@Req() req: any) {
    const ticket = randomUUID();
    await setSseTicket(ticket, {
      uid:       req.user.uid,
      email:     req.user.email || '',
      role:      req.user.role  || '',
      expiresAt: Date.now() + 60_000,
    });
    return { ticket };
  }

  @Sse('events')
  @SkipThrottle()
  @ApiOperation({ summary: 'Subscribe to real-time communication events stream (SSE)' })
  async sendCommunicationEvents(@Req() req: any, @Query('ticket') ticket?: string): Promise<Observable<MessageEvent>> {
    // Accept either ticket-based auth (preferred — token never in URL) or fall
    // back to the legacy req.user populated by FirebaseAuthGuard for backwards compat.
    let uid: string;
    let email: string;
    let role: string;

    if (ticket) {
      const info = await getSseTicketInfo(ticket);
      if (!info || info.expiresAt < Date.now()) {
        throw new UnauthorizedException('SSE ticket is invalid or has expired');
      }
      await deleteSseTicket(ticket); // one-time use
      uid   = info.uid;
      email = info.email;
      role  = info.role;
    } else {
      uid   = req.user?.uid   || '';
      email = req.user?.email || '';
      role  = req.user?.role  || '';
    }

    this.logger.log(`[SSE:Communication] Client connected uid=${uid}`);
    return this.eventsService.subscribe(uid, email, role);
  }

  @Get('conversations')
  @HttpCode(200)
  @ApiOperation({ summary: 'List user conversations' })
  @ApiResponse({ status: 200, description: 'Array of user conversations' })
  async getConversations(@Req() req: any) {
    const userId = req.user.uid;
    return await this.communicationService.getConversations(userId);
  }

  @Get('conversations/unread-count')
  @HttpCode(200)
  @ApiOperation({ summary: 'Get total unread message count for user' })
  @ApiResponse({ status: 200, description: 'Unread message count' })
  async getUnreadCount(@Req() req: any) {
    const userId = req.user.uid;
    return await this.communicationService.getUnreadCount(userId);
  }

  @Post('conversations')
  @HttpCode(201)
  @ApiOperation({ summary: 'Get or create conversation between participants' })
  @ApiResponse({ status: 201, description: 'Conversation record' })
  async getOrCreateConversation(@Req() req: any, @Body() dto: any) {
    const userId = req.user.uid;
    const result = await this.communicationService.getOrCreateConversation(dto, userId);
    
    const convData = result?.data || result;
    if (result.isNew) {
      // Emit targeted events to both participants only — no global broadcast.
      const { tenantId, landlordId } = (convData || {}) as { tenantId?: string; landlordId?: string };
      if (tenantId) {
        this.eventsService.emit({ type: 'conversation_new', userId: tenantId, data: convData });
      }
      if (landlordId && landlordId !== tenantId) {
        this.eventsService.emit({ type: 'conversation_new', userId: landlordId, data: convData });
      }
    }
    
    return { data: convData, ...(typeof convData === 'object' ? convData : {}) };
  }

  @Post('conversations/:id/typing')
  @HttpCode(200)
  @SkipThrottle()
  @ApiOperation({ summary: 'Broadcast a typing indicator to conversation participants' })
  @ApiParam({ name: 'id', description: 'Conversation ID' })
  async sendTyping(@Param('id') conversationId: string, @Req() req: any) {
    const userId = req.user.uid;
    // Emit the typing indicator to the OTHER participant — not the sender's own stream.
    // getParticipants() resolves which party is the recipient.
    try {
      if (typeof this.communicationService.getParticipants === 'function') {
        const { tenantId, landlordId } = await this.communicationService.getParticipants(conversationId);
        const recipientId = userId === tenantId ? landlordId : tenantId;
        if (recipientId) {
          this.eventsService.emit({
            type: 'typing_start',
            userId: recipientId,
            data: { conversationId, senderId: userId },
          });
        }
      }
    } catch (err: any) {
      // Non-fatal — typing indicators are best-effort
      this.logger.debug(`[sendTyping] Could not resolve participants: ${err?.message || err}`);
    }
    return { data: { ok: true } };
  }

  @Get('conversations/:id/messages')
  @HttpCode(200)
  @ApiOperation({ summary: 'Get messages for a conversation' })
  @ApiParam({ name: 'id', description: 'Conversation ID' })
  @ApiResponse({ status: 200, description: 'Array of conversation messages' })
  async getMessages(
    @Param('id') id: string,
    @Req() req: any,
    @Query('before') before?: string,
    @Query('limit') limitStr?: string,
  ) {
    const limit = limitStr ? Math.min(parseInt(limitStr, 10) || 50, 100) : 50;
    return await this.communicationService.getMessages(id, req.user, before, limit);
  }

  @Post('conversations/:id/messages')
  @HttpCode(201)
  @ApiOperation({ summary: 'Send message in conversation' })
  @ApiParam({ name: 'id', description: 'Conversation ID' })
  @ApiResponse({ status: 201, description: 'Created message item' })
  async sendMessage(@Param('id') conversationId: string, @Body() dto: SendMessageDto, @Req() req: any) {
    const userId = req.user.uid;
    const result = await this.communicationService.sendMessage(conversationId, dto, userId, req.user);

    // Emit targeted SSE events to participants.
    try {
      const eventData = { conversationId, senderId: userId, message: result.data };
      if (typeof this.communicationService.getParticipants === 'function') {
        const { tenantId, landlordId } = await this.communicationService.getParticipants(conversationId);
        if (tenantId) this.eventsService.emit({ type: 'message_new', userId: tenantId, data: eventData });
        if (landlordId && landlordId !== tenantId) this.eventsService.emit({ type: 'message_new', userId: landlordId, data: eventData });
        if (tenantId) this.eventsService.emit({ type: 'conversation_updated', userId: tenantId, data: { conversationId } });
        if (landlordId && landlordId !== tenantId) this.eventsService.emit({ type: 'conversation_updated', userId: landlordId, data: { conversationId } });
      } else {
        this.eventsService.emit({ type: 'message_new', data: eventData });
        this.eventsService.emit({ type: 'conversation_updated', data: { conversationId } });
      }
    } catch (err: any) {
      this.logger.warn(`[sendMessage] Failed to emit SSE events: ${err?.message || err}`);
      this.eventsService.emit({
        type: 'message_new',
        data: { conversationId, senderId: userId, message: result.data },
      });
    }

    return result;
  }

  @Patch('messages/:id/read')
  @HttpCode(200)
  @ApiOperation({ summary: 'Mark message as read' })
  @ApiParam({ name: 'id', description: 'Message ID' })
  @ApiResponse({ status: 200, description: 'Message marked read' })
  async markRead(@Param('id') messageId: string, @Req() req: any) {
    const userId = req?.user?.uid;
    const result = await this.communicationService.markRead(messageId, userId);
    const { conversationId } = result.data;

    // Emit targeted read events to both participants.
    // Reader's own event clears the badge in their other tabs; the other
    // participant's event updates their preview (e.g. "read" tick).
    try {
      const { tenantId, landlordId } = await this.communicationService.getParticipants(conversationId);

      this.eventsService.emit({ type: 'message_read', userId, data: { messageId, conversationId } });
      const otherParticipantId = userId === tenantId ? landlordId : tenantId;
      if (otherParticipantId && otherParticipantId !== userId) {
        this.eventsService.emit({ type: 'message_read', userId: otherParticipantId, data: { messageId, conversationId } });
      }

      // Also trigger a conversation list re-fetch on both sides
      this.eventsService.emit({ type: 'conversation_updated', userId: tenantId, data: { conversationId } });
      this.eventsService.emit({ type: 'conversation_updated', userId: landlordId, data: { conversationId } });
    } catch (err: any) {
      this.logger.warn(`[markRead] Failed to emit SSE events: ${err?.message || err}`);
    }

    return result;
  }

  @Patch('messages/:id/body')
  @HttpCode(200)
  @ApiOperation({ summary: 'Edit message body' })
  @ApiParam({ name: 'id', description: 'Message ID' })
  @ApiResponse({ status: 200, description: 'Message updated' })
  async editMessage(@Param('id') messageId: string, @Body() dto: EditMessageDto, @Req() req: any) {
    const userId = req.user.uid;
    const result = await this.communicationService.editMessage(messageId, dto.body, userId);

    // Emit targeted events to both participants instead of a global broadcast.
    const editedAt = new Date().toISOString();
    const conversationId: string = (result.data as any)?.conversationId || '';
    if (conversationId) {
      try {
        const { tenantId, landlordId } = await this.communicationService.getParticipants(conversationId);
        const eventData = { messageId, conversationId, body: dto.body, editedAt };
        if (tenantId) this.eventsService.emit({ type: 'message_edit', userId: tenantId, data: eventData });
        if (landlordId) this.eventsService.emit({ type: 'message_edit', userId: landlordId, data: eventData });
      } catch (err: any) {
        this.logger.warn(`[editMessage] Failed to emit targeted SSE events: ${err?.message || err}`);
      }
    }

    return result;
  }

  @Delete('messages/:id')
  @HttpCode(200)
  @ApiOperation({ summary: 'Delete a message' })
  @ApiParam({ name: 'id', description: 'Message ID' })
  @ApiResponse({ status: 200, description: 'Message deleted' })
  async deleteMessage(@Param('id') messageId: string, @Req() req: any) {
    const userId = req.user.uid;
    const result = await this.communicationService.deleteMessage(messageId, userId);

    // Emit targeted events to both participants instead of a global broadcast.
    const deletedAt = new Date().toISOString();
    const conversationId: string = (result.data as any)?.conversationId || '';
    if (conversationId) {
      try {
        const { tenantId, landlordId } = await this.communicationService.getParticipants(conversationId);
        const eventData = { messageId, conversationId, deletedAt };
        if (tenantId) this.eventsService.emit({ type: 'message_delete', userId: tenantId, data: eventData });
        if (landlordId) this.eventsService.emit({ type: 'message_delete', userId: landlordId, data: eventData });
      } catch (err: any) {
        this.logger.warn(`[deleteMessage] Failed to emit targeted SSE events: ${err?.message || err}`);
      }
    }

    return result;
  }

  // ── Attachments ───────────────────────────────────────────────────────────

  @Get('attachments/:id')
  @HttpCode(200)
  @ApiOperation({ summary: 'Get attachment metadata' })
  @ApiParam({ name: 'id', description: 'Attachment ID' })
  @ApiResponse({ status: 200, description: 'Attachment metadata' })
  async getAttachment(@Param('id') attachmentId: string) {
    return await this.communicationService.getAttachment(attachmentId);
  }

  @Post('attachments')
  @HttpCode(201)
  @ApiOperation({ summary: 'Save attachment metadata' })
  @ApiResponse({ status: 201, description: 'Saved attachment' })
  async saveAttachment(@Req() req: any, @Body() dto: any) {
    const userId = req.user.uid;
    return await this.communicationService.saveAttachment(userId, dto);
  }

  @Delete('attachments/:id')
  @HttpCode(200)
  @ApiOperation({ summary: 'Delete attachment metadata' })
  @ApiParam({ name: 'id', description: 'Attachment ID' })
  @ApiResponse({ status: 200, description: 'Attachment deleted' })
  async deleteAttachment(@Param('id') attachmentId: string) {
    return await this.communicationService.deleteAttachment(attachmentId);
  }
}
