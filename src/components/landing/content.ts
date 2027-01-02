// Edit shop details here. Replace every value marked TODO.
export const SHOP = {
  name: "Wakulima Agrovet",
  town: "Kiserian",
  phone: "254700000000", // TODO: real WhatsApp number, no "+"
  hours: "Mon to Sat, 8am to 6pm", // TODO: confirm
  landmark: "Kiserian town", // TODO: add a landmark
};

export const whatsapp = (
  text = "",
  name = SHOP.name,
  phone = SHOP.phone,
) => {
  const message = text || `Hello ${name}, I would like to order:`;
  return `https://wa.me/${phone.replace(/[^\d]/g, "")}?text=${encodeURIComponent(message)}`;
};

export const directions = (address = `${SHOP.name} ${SHOP.town}`, name = SHOP.name) =>
  `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(address || name)}`;

export const CATEGORIES = [
  ["Animal health", "Dewormers, tick control and vet supplies."],
  ["Feeds and supplements", "Dairy, poultry and pig feeds, mineral licks."],
  ["Seeds", "Maize, beans, vegetables and fodder."],
  ["Fertilisers", "Planting and top dressing."],
  ["Crop protection", "Pest, disease and weed control."],
  ["Farm equipment", "Sprayers, feeders, drinkers and tools."],
];

// Add your offers here; the section stays hidden while this is empty.
export const OFFERS: { title: string; detail: string }[] = [];
