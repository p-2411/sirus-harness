export type FeedbackKind = 'info' | 'success' | 'warning' | 'error';

export interface Feedback {
  kind: FeedbackKind;
  text: string;
  showIcon?: boolean;
  panel?: boolean;
  markdown?: boolean;
}
