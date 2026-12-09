export interface GroupPolicy {
  mode: 'all' | 'selected' | 'off';
  chats: { id: string; name: string }[];
}

export interface DirectoryQuery {
  kind: 'roots' | 'departments' | 'users' | 'chats' | 'members';
  parent?: string;
  cursor?: string;
}
export interface DirectoryItem {
  kind: 'department' | 'user' | 'chat';
  id: string;
  name: string;
}
export interface DirectoryPage {
  items: DirectoryItem[];
  next: string | null;
  /** Number of contact user groups on this scope page, not IM chats or selectable users. */
  contactGroupCount?: number;
}
