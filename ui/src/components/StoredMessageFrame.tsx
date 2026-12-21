import { useAddImageSender, useImageSenders } from "../api/hooks";
import type { MessageDetail } from "../api/types";
import { errorText } from "../lib/errors";
import { MessageFrame, type MessageImages } from "./MessageFrame";
import { useToast } from "./Toast";

/** What From must look like for "Always show images" to be offered (the stored value can be an envelope fallback). */
const ADDRESS = /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]+$/;

/**
 * The images part of a stored message's frame. Received mail from a sender on the project's
 * always-show list loads remote images without the click, and offers to join that list once the
 * owner has shown them. Outbound mail (drafts, sent) gets the button only: its From is Kite's own
 * address.
 */
function useMessageImages(message: MessageDetail): MessageImages {
  const inbound = message.direction === "in";
  const offer = inbound && ADDRESS.test(message.from_addr);
  const senders = useImageSenders(offer ? message.project_id : undefined);
  const add = useAddImageSender(message.project_id);
  const notify = useToast();
  const address = message.from_addr;
  const listed = offer && (senders.data ?? []).some((sender) => sender.address === address);
  return {
    messageId: message.id,
    // Only received mail keeps the raw message the embedded parts come from; drafts and sent mail
    // have none, so no cid: is asked for.
    inline: message.has_raw ? message.body?.inline : [],
    autoRemote: listed,
    alwaysShow: offer
      ? {
          address,
          busy: add.isPending,
          onAdd: () =>
            add.mutate(address, {
              onSuccess: () => notify(`Images from ${address} will load automatically`),
              onError: (error) => notify(errorText(error), "error"),
            }),
        }
      : undefined,
  };
}

/** The body of a stored message (received, draft or sent), with its images. Template and compose previews use MessageFrame alone. */
export function StoredMessageFrame({ message, title, size }: { message: MessageDetail & { body: NonNullable<MessageDetail["body"]> }; title: string; size: "fill" | "fixed" }) {
  const images = useMessageImages(message);
  return <MessageFrame html={message.body.html} text={message.body.text} title={title} size={size} images={images} />;
}
