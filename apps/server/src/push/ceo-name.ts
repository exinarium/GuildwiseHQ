/** The organization's CEO agent, who advises on Desk items (named in the notification); `d` is the desk item. */
export const CEO_NAME_SQL = `(SELECT ca.name FROM ceo_settings cs JOIN agents ca ON ca.id = cs.agent_id WHERE cs.org_id = d.org_id)`;
