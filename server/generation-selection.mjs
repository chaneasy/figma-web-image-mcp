import { randomUUID } from 'node:crypto';
import { getDataDir, validId } from './config.mjs';

// User replies belong to the host conversation. Enforce the order and scope of
// the choices here, without holding the operation lock while waiting for a reply.
const pending = new Map();
const lifetime = 30 * 60_000;

function stop(code, message) {
  throw Object.assign(new Error(message), {code, details:{generationSubmitted:false}});
}

export function startSelection(snapshot, teams) {
  if (!snapshot?.api?.userId) stop('FIGMA_LOGIN_REQUIRED','请先完成登录，再列出本次生图的团队。');
  const now = Date.now();
  for (const [id, entry] of pending) if (entry.expires <= now) pending.delete(id);
  if (pending.size >= 64) pending.delete(pending.keys().next().value);
  const id = randomUUID();
  pending.set(id, {dir:getDataDir(), user:snapshot.api.userId, login:snapshot.createdAt,
    expires:now+lifetime, teams:new Set(teams.map(t=>t.id)), projects:new Set()});
  return id;
}

function selection(snapshot, id) {
  const entry = pending.get(id);
  if (!entry || entry.expires <= Date.now() || entry.dir !== getDataDir() ||
      entry.user !== snapshot?.api?.userId || entry.login !== snapshot?.createdAt) {
    pending.delete(id);
    stop('SELECTION_EXPIRED','本次选择已失效，请用 figma_list_teams（for_generation=true）重新确认团队和项目。');
  }
  return entry;
}

export function confirmTeam(snapshot, id, team) {
  const entry = selection(snapshot,id);
  if (!entry.teams.has(team) || (entry.team && entry.team !== team)) {
    stop('TEAM_MISMATCH','请选择本次列出的团队。更换团队时请重新开始确认。');
  }
  entry.team = team;
  return projects => {
    for (const project of projects) entry.projects.add(project.id);
  };
}

export function consumeSelection(snapshot, {selection_id, team, project_id, project_confirmed}) {
  if (!selection_id || !validId(team)) {
    stop('TEAM_CONFIRMATION_REQUIRED','请先调用 figma_list_teams（for_generation=true），向用户展示团队并等待选择。');
  }
  const entry = selection(snapshot,selection_id);
  if (!entry.team) stop('TEAM_CONFIRMATION_REQUIRED','请等待用户选择团队后，带上 selection_id 和团队 ID 调用 figma_list_projects。');
  if (entry.team !== team) stop('TEAM_MISMATCH','团队与本次确认不一致，请重新选择。');
  if (!validId(project_id) || project_confirmed !== true) {
    stop('PROJECT_CONFIRMATION_REQUIRED','请展示该团队的项目并等待用户明确确认具体项目。');
  }
  if (!entry.projects.has(project_id)) stop('PROJECT_MISMATCH','项目不在本次展示的列表中，请重新核对。');
  pending.delete(selection_id);
}
