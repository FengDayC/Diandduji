// The only operations a live session may deliver to a single book view.
export type CompanionCommand =
  | { name: 'get_reading_context' }
  | { name: 'get_selection' }
  | { name: 'wait_for_change'; revision: string }
  | {
      name: 'mark_text';
      revision: string;
      quote: string;
      occurrence: number;
      style: 'circle' | 'highlight';
      message?: string;
    }
  | { name: 'clear_mark'; revision: string };

export type CompanionResult =
  | {
      revision: string;
      title?: string;
      chapter?: string;
      text?: string;
      selection?: string;
      truncated?: boolean;
      changed?: boolean;
      marked?: boolean;
    }
  | { error: string };

export interface CompanionJob {
  id: string;
  command: CompanionCommand;
}
