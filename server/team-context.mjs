import { validId } from './config.mjs';

export function cleanLabel(s) {
  return typeof s === 'string' ? s.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 160) : '';
}

// Only accept team evidence from the freshly verified file, never a stale header or local alias.
export function pageContext(page, fileKey) {
  const file = page.editing_file ?? page.file ?? {};
  const folder = file.folder ?? file.project ?? {};
  const team = file.team ?? folder.team ?? {};
  const unique = values => [...new Set(values.filter(v => v != null && v !== ''))];
  const teamIds = unique([file.team_id, file.teamId, folder.team_id, team.id, page.page_load_team_id, page.team_id]);
  const plans = unique([page.plan_id, folder.plan_id, file.team_user?.plan_id]);
  const teamId = teamIds[0];
  const projectIds = unique([file.folder?.id, file.folder_id, file.project?.id, file.project_id]);
  const projectId = projectIds.length === 1 ? projectIds[0] : undefined;
  const planId = typeof plans[0] === 'string' && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(plans[0]) ? plans[0] : undefined;
  const matched = [file.key,file.file_key,page.file_key].includes(fileKey);
  if (teamIds.length > 1 || plans.length > 1) return {issue:'TEAM_CONTEXT_CONFLICT'};
  const known = [];
  if (Array.isArray(page.teams)) {
    for (const item of page.teams.slice(0,500)) {
      if (validId(item?.id) && cleanLabel(item.name)) known.push({id:item.id, name:cleanLabel(item.name)});
    }
  }
  const result = {matched, planId, known, fileName:cleanLabel(file.name),
    teamName:cleanLabel(team.name ?? file.team_name ?? page.team_name),
    projectName:cleanLabel(folder.name), projectId:validId(projectId)?projectId:undefined};
  if (matched && validId(teamId)) result.teamId = teamId;
  // A generic account quota is not evidence for a particular team. Never extrapolate
  // a balance from monthly allowances or credit usage. These fields are optional.
  const meter = page.ai_credits;
  if (matched && result.teamId && planId && meter?.plan_id === planId && meter.team_id === teamId &&
      meter.user_id && Number.isSafeInteger(meter.remaining) && meter.remaining >= 0) {
    result.balance = {userId:meter.user_id, remaining:meter.remaining};
  }
  return result;
}
