export type CompanionTransport = 'usb' | 'bluetooth' | 'lan'
export const maxCompanionFrameSize = 176

export function transportName(transport: CompanionTransport) {
  if (transport === 'lan') return 'local network'
  return transport === 'bluetooth' ? 'Bluetooth' : 'USB'
}
