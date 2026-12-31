// Edit shop details here. Replace every value marked TODO.
export const SHOP = {
  name: "Wakulima Agrovet",
  town: "Kiserian",
  phone: "254700000000", // TODO: real WhatsApp number, no "+"
  hours: "Mon to Sat, 8am to 6pm", // TODO: confirm
  landmark: "Kiserian town", // TODO: add a landmark
};

export const whatsapp = (text = "Hello Wakulima Agrovet, I would like to order:") =>
  `https://wa.me/${SHOP.phone}?text=${encodeURIComponent(text)}`;

export const directions = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(
  `${SHOP.name} ${SHOP.town}`,
)}`;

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
