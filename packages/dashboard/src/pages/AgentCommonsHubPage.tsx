import { TabbedPage } from '../components/TabbedPage';
import { AgentCommonsPage } from './AgentCommonsPage';
import { InteractionBoardPage } from './InteractionBoardPage';
import { CommonsSignals } from './agent-commons/Signals';
import { CommonsProjectRoom } from './agent-commons/ProjectRoom';
import { CommonsTimeline } from './agent-commons/Timeline';

/** Nav cut (UX-30): the Lab's Interaction Board is the full interaction ledger behind the Commons conversations. */
export function AgentCommonsHubPage() {
  return <TabbedPage title="Agent Commons" tabs={[
    { id: 'commons', label: 'Commons', element: <AgentCommonsPage /> },
    { id: 'interactions', label: 'Interaction board', element: <InteractionBoardPage /> },
    { id: 'timeline', label: 'Timeline', element: <CommonsTimeline /> },
    { id: 'signals', label: 'Signals', element: <CommonsSignals /> },
    { id: 'project-room', label: 'Project room', element: <CommonsProjectRoom /> },
  ]} />;
}
