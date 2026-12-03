import { getFirebaseFunctions } from './firebase';

async function callConversationFunction<TInput extends Record<string, string>, TOutput>(
  name: string,
  data: TInput,
): Promise<TOutput> {
  const [functions, { httpsCallable }] = await Promise.all([
    getFirebaseFunctions(),
    import('firebase/functions'),
  ]);
  const result = await httpsCallable<TInput, TOutput>(functions, name)(data);
  return result.data;
}

export function startConversation(
  recipientType: 'coach' | 'academy',
  recipientId: string,
  text: string,
): Promise<{ conversationId: string; created: boolean }> {
  return callConversationFunction('startConversation', { recipientType, recipientId, text });
}

export function respondToConversation(
  conversationId: string,
  decision: 'accept' | 'decline',
): Promise<void> {
  return callConversationFunction('respondToConversation', { conversationId, decision });
}

export function sendConversationMessage(
  conversationId: string,
  text: string,
): Promise<void> {
  return callConversationFunction('sendConversationMessage', { conversationId, text });
}

export function reportConversation(
  conversationId: string,
  reason: string,
  messageId?: string,
): Promise<void> {
  return callConversationFunction(
    'reportConversation',
    messageId ? { conversationId, reason, messageId } : { conversationId, reason },
  );
}

export function blockAccount(targetUid: string): Promise<void> {
  return callConversationFunction('blockAccount', { targetUid });
}
