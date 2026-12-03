export type RequestStatus = 'pending' | 'accepted' | 'rejected' | 'cancelled';
export type RelationshipInitiator = 'academy' | 'coach';

export function canRespondToRelationship(
  status: string,
  initiator: RelationshipInitiator,
  actorRole: RelationshipInitiator,
): boolean {
  return status === 'pending' && initiator !== actorRole;
}

export function canResubmitRequest(status: string | undefined): boolean {
  return status === undefined || status === 'rejected' || status === 'cancelled';
}
