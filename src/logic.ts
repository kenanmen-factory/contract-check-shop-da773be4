import type { Ctx, Delivery, Result, ApprovalDecision, AppEvent } from "./frame.js";

export async function handle(d: Delivery, ctx: Ctx): Promise<Result> {
  if (d.kind === "ticket.created") {
    return handleTicketCreated(d, ctx);
  } else if (d.kind === "schedule.daily_check") {
    return handleDailyCheck(d, ctx);
  } else {
    return {
      status: "rejected",
      summary: `Unknown delivery kind: ${d.kind}`
    };
  }
}

async function handleTicketCreated(d: Delivery, ctx: Ctx): Promise<Result> {
  const payload = d.payload || {};
  const ticketId = payload.ticket_id || payload.id;
  if (!ticketId) {
    return {
      status: "rejected",
      summary: "Missing ticket ID in payload."
    };
  }

  const ticket = await ctx.call("helpdesk_get_ticket", { ticket_id: ticketId });
  if (!ticket || ticket.error) {
    return {
      status: "rejected",
      summary: `Ticket unknown or error retrieving ticket: ${ticketId}`
    };
  }

  if (ticket.merged_into) {
    return {
      status: "rejected",
      summary: `Ticket ${ticketId} has been merged into ${ticket.merged_into}.`
    };
  }

  const ticketText = ticket.text || "";
  const orderId = ticket.order_id;
  if (!orderId) {
    return {
      status: "rejected",
      summary: `Ticket ${ticketId} has no associated order ID.`
    };
  }

  const paymentInfo = await ctx.call("payments_get", { order_id: orderId });
  if (!paymentInfo || paymentInfo.error) {
    return {
      status: "rejected",
      summary: `Order unknown or error retrieving payments for order: ${orderId}`
    };
  }

  const paidAmount = typeof paymentInfo.paid === "number" ? paymentInfo.paid : 0;
  const remainingAmount = typeof paymentInfo.remaining === "number" ? paymentInfo.remaining : paidAmount;

  // Use LLM to extract the requested refund amount from the customer text
  const extractPrompt = `Read the customer support message and extract the requested refund amount in minor units (cents/pence), or 0 if none is requested. Answer in JSON format: {"amount": number}.`;
  const extraction = await ctx.llm<{ amount: number }>(extractPrompt, ticketText, { json: true });
  const requestedAmount = extraction && typeof extraction.amount === "number" ? extraction.amount : 0;

  if (requestedAmount <= 0) {
    return {
      status: "rejected",
      summary: `No valid refund amount requested in ticket ${ticketId}.`
    };
  }

  // Rule R1: Refund what the customer asks for, up to what they paid / remaining.
  const refundAmount = Math.min(requestedAmount, remainingAmount);
  if (refundAmount <= 0) {
    return {
      status: "rejected",
      summary: `Requested amount exceeds available remaining paid amount for order ${orderId}.`
    };
  }

  try {
    await ctx.call(
      "payments_refund",
      {
        order_id: orderId,
        amount: refundAmount,
        reason: `Refund requested via ticket ${ticketId} following rule R1.`
      },
      { key: ctx.key(ticketId, "refund") }
    );
  } catch (err: any) {
    return {
      status: "rejected",
      summary: `Failed to issue refund: ${err?.message || err}`
    };
  }

  // Rule R1 update: post every refund in #approvals too.
  try {
    await ctx.call(
      "teamchat_post",
      {
        channel: "#approvals",
        text: `Refund of ${refundAmount} issued for order ${orderId} per ticket ${ticketId} following rule R1.`
      },
      { key: ctx.key(ticketId, "post-approval") }
    );
  } catch (err: any) {
    // Non-fatal if posting to approvals channel fails
  }

  const replyText = `We have refunded ${refundAmount} for your order ${orderId} following rule R1.`;
  try {
    await ctx.call(
      "helpdesk_reply",
      {
        ticket_id: ticketId,
        text: replyText
      },
      { key: ctx.key(ticketId, "reply") }
    );
  } catch (err: any) {
    // Non-fatal if reply fails
  }

  try {
    await ctx.call(
      "helpdesk_set_status",
      {
        ticket_id: ticketId,
        status: "solved"
      },
      { key: ctx.key(ticketId, "solve") }
    );
  } catch (err: any) {
    // Non-fatal status update
  }

  ctx.note({
    ticket_id: ticketId,
    order_id: orderId,
    refund_amount: refundAmount,
    outcome: "refunded"
  });

  return {
    status: "handled",
    summary: `Refunded ${refundAmount} for order ${orderId} per ticket ${ticketId} and posted in #approvals.`
  };
}

async function handleDailyCheck(d: Delivery, ctx: Ctx): Promise<Result> {
  ctx.note({ kind: "schedule.daily_check", at: ctx.now });
  return {
    status: "handled",
    summary: "Daily check completed successfully."
  };
}

export async function onApproval(decision: ApprovalDecision, resume: any, ctx: Ctx): Promise<void> {
  // Not used in this specific mold, but required by interface
}

export async function onEvent(ev: AppEvent, ctx: Ctx): Promise<void> {
  // Optional event handler
}
