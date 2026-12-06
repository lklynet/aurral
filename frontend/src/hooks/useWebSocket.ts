import { useEffect, useRef, useState } from "react";
import {
  getConnectionStatus,
  subscribeToChannel,
  subscribeToStatus,
} from "../utils/webSocketConnection.ts";
import type { WebSocketChannelMessage } from "../../../backend/services/websocketService.ts";

export function useWebSocketChannel(
  channel: string,
  onMessage: (message: WebSocketChannelMessage) => void,
  options: { enabled?: boolean } = {},
) {
  const { enabled = true } = options;
  const onMessageRef = useRef(onMessage);
  const [status, setStatus] = useState(getConnectionStatus);
  onMessageRef.current = onMessage;

  useEffect(() => {
    if (!enabled) {
      setStatus("closed");
      return undefined;
    }

    const unsubscribeStatus = subscribeToStatus(setStatus);
    const unsubscribeChannel = subscribeToChannel(channel, (message: WebSocketChannelMessage) => {
      onMessageRef.current?.(message);
    });

    return () => {
      unsubscribeChannel();
      unsubscribeStatus();
    };
  }, [channel, enabled]);

  return { isConnected: status === "open", isDisconnected: status === "closed" };
}
