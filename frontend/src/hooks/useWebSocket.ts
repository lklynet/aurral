import { useEffect, useRef, useState } from "react";
import {
  isWebSocketOpen,
  subscribeToChannel,
  subscribeToStatus,
} from "../utils/webSocketConnection.ts";
import type { WebSocketChannelMessage } from "../../../backend/services/websocketService.ts";

export function useWebSocketStatus(enabled = true) {
  const [isConnected, setIsConnected] = useState(isWebSocketOpen);

  useEffect(() => {
    if (!enabled) return undefined;
    return subscribeToStatus(setIsConnected);
  }, [enabled]);

  return enabled && isConnected;
}

export function useWebSocketChannel(
  channel: string,
  onMessage: (message: WebSocketChannelMessage) => void,
  options: { enabled?: boolean } = {},
) {
  const { enabled = true } = options;
  const onMessageRef = useRef(onMessage);
  const [isConnected, setIsConnected] = useState(isWebSocketOpen);

  useEffect(() => {
    onMessageRef.current = onMessage;
  });

  useEffect(() => {
    if (!enabled) return undefined;

    const unsubscribeStatus = subscribeToStatus(setIsConnected);
    const unsubscribeChannel = subscribeToChannel(channel, (message: WebSocketChannelMessage) => {
      onMessageRef.current(message);
    });

    return () => {
      unsubscribeChannel();
      unsubscribeStatus();
    };
  }, [channel, enabled]);

  return { isConnected: enabled && isConnected };
}
