// src/lib/touchpoints/channel.ts
// q35 Part 2: which channel a follow-up draft goes out on (Shane, 2026-12-04, with his answers of the same day). Pure:
// no imports, so the harness (scripts/touchpoints/followup-tamper.cjs) runs it directly.
//
//   text_no_reply, inbound_no_reply   reply on the channel they used to write to us: a text gets a text, an email an email
//   booking_link_not_booked           the channel the link went out on: a Hub text carrying the link within an hour of it
//                                     is a text, a mailbox email to them within that hour is an email; otherwise as below
//   every other card                  the channel of the latest ONE-TO-ONE outbound touch with them (a Hub text a person
//                                     sent, or a mailbox email); with none, the channel of their latest inbound message;
//                                     with neither, email
// Campaign, broadcast and engine sends never count (decision 1): the caller passes only one-to-one touches.

export type Channel = 'email' | 'sms'
export const CHANNELS: Channel[] = ['email', 'sms']
export interface ChannelTouch { channel: Channel; direction: 'outbound' | 'inbound'; at: number }
/** How long after a booking link was made the send that carried it is looked for. */
export const LINK_SEND_WINDOW_MS = 60 * 60_000

/** The channel the booking link went out on, or null when no send carried it within the window. */
export function linkChannel(linkAt: number, textsWithCode: number[], emailsTo: number[]): Channel | null {
  const inWindow = (t: number) => t >= linkAt && t - linkAt <= LINK_SEND_WINDOW_MS
  const text = textsWithCode.filter(inWindow).sort((a, b) => a - b)[0]
  const email = emailsTo.filter(inWindow).sort((a, b) => a - b)[0]
  if (text === undefined && email === undefined) return null
  if (email === undefined) return 'sms'
  if (text === undefined) return 'email'
  return text <= email ? 'sms' : 'email'
}

export interface ChannelChoice { channel: Channel; why: string }

/** The last channel used with the person: the latest one-to-one outbound, else their latest inbound, else email. */
export function lastChannel(touches: ChannelTouch[]): ChannelChoice {
  const latest = (dir: 'outbound' | 'inbound') => touches.filter((t) => t.direction === dir && Number.isFinite(t.at)).sort((a, b) => b.at - a.at)[0]
  const out = latest('outbound')
  if (out) return { channel: out.channel, why: out.channel === 'sms' ? 'our last message to them was a text' : 'our last message to them was an email' }
  const inb = latest('inbound')
  if (inb) return { channel: inb.channel, why: inb.channel === 'sms' ? 'they last wrote to us by text' : 'they last wrote to us by email' }
  return { channel: 'email', why: 'no earlier messages, so email' }
}

/** The channel for one card. `link` is the booking link's own channel (linkChannel), for a booking card only. */
export function resolveChannel(kind: string, touches: ChannelTouch[], link: Channel | null = null): ChannelChoice {
  if (kind === 'text_no_reply') return { channel: 'sms', why: 'they texted us' }
  if (kind === 'inbound_no_reply') return { channel: 'email', why: 'they emailed us' }
  if (kind === 'booking_link_not_booked' && link) return { channel: link, why: link === 'sms' ? 'the booking link went out by text' : 'the booking link went out by email' }
  return lastChannel(touches)
}
