import { createContext } from 'react';
import type { TaskRow } from '../../lib/types';

/** Set by a page that shows task details in a drawer: card titles then open it instead of the task page. */
export const TaskOpenContext = createContext<((task: TaskRow) => void) | null>(null);
