import { CATEGORIES, OFFERS, whatsapp } from "./content";

export default function Features({ name, phone }: { name: string; phone: string }) {
  return (
    <>
      {OFFERS.length > 0 && (
        <section className="wa-wrap">
          <h2>Current offers</h2>
          <ul className="wa-grid">
            {OFFERS.map((o) => (
              <li key={o.title}><h3>{o.title}</h3><p>{o.detail}</p></li>
            ))}
          </ul>
        </section>
      )}
      <section className="wa-wrap">
        <h2>What we stock</h2>
        <ul className="wa-grid">
          {CATEGORIES.map(([title, detail]) => (
            <li key={title}>
              <h3>{title}</h3>
              <p>{detail}</p>
              <a href={whatsapp(`Hello ${name}, do you have ${title.toLowerCase()} in stock?`, name, phone)}>Ask about stock</a>
            </li>
          ))}
        </ul>
      </section>
      <section className="wa-wrap">
        <h2>How to order</h2>
        <ol>
          <li>Send us your list on WhatsApp.</li>
          <li>We confirm stock and price.</li>
          <li>Pay by M-Pesa.</li>
          <li>Pick up at the shop, or ask us about delivery.</li>
        </ol>
      </section>
    </>
  );
}
