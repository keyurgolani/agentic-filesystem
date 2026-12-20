// The organize workspace (redesign wave 2): its stage frames, registered through the shell's extension points
// (shell/registry.ts). Generic frames serve every lens; the photos frames win for a photos organization. Wave 3
// registers the files frames (WP-F1, WP-F2), Refine (WP-R1) and Apply and Done (WP-A1) the same way.
import { registerStageFrame } from '../../shell/registry';
import { UnderstandFrame } from './Understand';
import { ClarifyFrame } from './Clarify';
import { PhotosProposeFrame } from './PhotosPropose';
import { ApplyFrame, DoneFrame } from './fallbacks';
import { FilesUnderstandFrame } from './FilesUnderstand';
import { FilesProposeFrame } from './FilesPropose';

registerStageFrame('understand', UnderstandFrame);
registerStageFrame('clarify', ClarifyFrame);
// Wave 4: the old files organizer is no longer a frame anywhere in the new design (an organization with both lenses
// shows the files lens and the photos lens one part at a time; see Workspace.tsx).
registerStageFrame('propose', FilesProposeFrame);
registerStageFrame('refine', FilesProposeFrame);
registerStageFrame('apply', ApplyFrame);
registerStageFrame('done', DoneFrame);
registerStageFrame('propose', PhotosProposeFrame, 'photos');
registerStageFrame('refine', PhotosProposeFrame, 'photos');
// Wave 3: the files lens (WP-F1 Understand, WP-F2 Propose, WP-R1 Refine); Apply and Done are shared (WP-A1).
registerStageFrame('understand', FilesUnderstandFrame, 'files');
registerStageFrame('propose', FilesProposeFrame, 'files');
registerStageFrame('refine', FilesProposeFrame, 'files');

export { default } from './Workspace';
