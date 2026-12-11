export const businessCategories = [
  'OTHER', 'AUTO', 'APPAREL', 'BEAUTY', 'EDU', 'ENTERTAIN', 'EVENT_PLAN', 'FINANCE', 'GROCERY', 'GOVT',
  'HOTEL', 'HEALTH', 'NONPROFIT', 'PROF_SERVICES', 'RETAIL', 'TRAVEL', 'RESTAURANT',
  'ALCOHOL', 'ONLINE_GAMBLING', 'PHYSICAL_GAMBLING', 'OTC_DRUGS',
] as const;

export interface BusinessDetails {
  about: string;
  description: string;
  address: string;
  email: string;
  websites: string[];
  vertical: string;
}

export interface BusinessProfile extends BusinessDetails {
  phoneId: string;
  phone: string;
  name: string;
  nameStatus?: string;
  requestedName?: string;
  requestedNameStatus?: string;
  photoUrl?: string;
}
