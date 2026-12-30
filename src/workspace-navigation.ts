export const primarySections = ['Chats', 'Contacts', 'Channels', 'Map'] as const
export const secondarySections = ['Discovery', 'Diagnostics', 'Settings'] as const
export const sections = [...primarySections, ...secondarySections] as const
export type Section = typeof sections[number]
