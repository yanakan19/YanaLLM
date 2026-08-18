import { queryTokens } from './indexer.js';
import { retrieve, assembleContext, workspaceSystemPrompt, RETRIEVAL_DEFAULTS } from './retrieval.js';
import { renderSkill } from './skills.js';

// Turns `{ workspaceId, skillIds }` on a chat request into the `systemPrompt`
// and `extraContext` that runCouncil already accepts.
//
// ORDER MATTERS. Skills come first and the workspace grounding rules come last,
// because the last instruction in a system prompt is the one models weight most
// heavily, and "answer only from these excerpts, cite the paths" is the rule we
// least want a skill's prose to talk the panel out of.

export function buildChatAugmentation({ registry, workspaceId, skillIds = [], question, onEvent, options = {} }) {
  const systemParts = [];
  const contextParts = [];
  const meta = { workspace: null, skills: [], truncated: false };

  for (const id of skillIds) {
    const skill = registry.get(id);
    // A silently-dropped skill would make the answer quietly wrong in a way the
    // user cannot see, so an expired/unknown id is the caller's problem to
    // surface, not ours to paper over.
    if (!skill || skill.kind !== 'skill' || !skill.pack) {
      const err = new Error(`Skill ${id} is not available — it may have expired (workspaces and skills do not survive a restart).`);
      err.code = 'skill_not_found';
      err.status = 404;
      throw err;
    }
    const rendered = renderSkill(skill);
    systemParts.push(rendered.systemPrompt);
    if (rendered.extraContext) contextParts.push(rendered.extraContext);
    meta.skills.push({ id, name: skill.name });
  }

  if (meta.skills.length > 0) {
    onEvent?.({ type: 'status', message: `Applying ${meta.skills.length} skill${meta.skills.length === 1 ? '' : 's'}…` });
  }

  if (workspaceId) {
    const workspace = registry.get(workspaceId);
    if (!workspace || !workspace.index) {
      const err = new Error(`Workspace ${workspaceId} is not available — it may have expired or been evicted (workspaces do not survive a restart).`);
      err.code = 'workspace_not_found';
      err.status = 404;
      throw err;
    }

    onEvent?.({ type: 'status', message: `Searching ${workspace.index.manifest.length} indexed files…` });

    const tokens = queryTokens(question);
    const retrieved = retrieve(workspace.index, tokens, options);
    const assembled = assembleContext(workspace.index, retrieved, options);

    if (assembled.usedFiles.length === 0) {
      // Say so rather than sending an empty context block: the panel would
      // otherwise answer from general knowledge while the user believes it is
      // reading their repo.
      onEvent?.({ type: 'status', message: 'No files matched that question — answering without workspace context.' });
      contextParts.push(
        `No files in the workspace "${workspace.name}" matched the keywords in this question. Say that you could not find relevant files rather than guessing about the code.`,
      );
    } else {
      const n = assembled.usedFiles.length;
      onEvent?.({ type: 'status', message: `Reading ${n} file${n === 1 ? '' : 's'}…` });
      contextParts.push(assembled.text);
    }

    systemParts.push(
      workspaceSystemPrompt({ name: workspace.name, fileCount: workspace.index.manifest.length }),
    );
    meta.workspace = {
      id: workspaceId,
      name: workspace.name,
      files: assembled.usedFiles,
      truncated: assembled.truncated,
      omittedFiles: assembled.omittedFiles,
      contextChars: assembled.chars,
    };
    meta.truncated = meta.truncated || assembled.truncated;
  }

  return {
    systemPrompt: systemParts.length > 0 ? systemParts.join('\n\n---\n\n') : undefined,
    extraContext: contextParts.length > 0 ? contextParts.join('\n\n---\n\n') : undefined,
    meta,
  };
}

export { RETRIEVAL_DEFAULTS };
