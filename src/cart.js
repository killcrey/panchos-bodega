// Client-side cart, persisted in localStorage so it survives a reload.
// Free ($0) items never go through here — they stay on the existing
// email-capture download flow, which has nothing to do with Stripe checkout.
import { basePriceCents as salePriceOrRegular } from './sale.js'

const CART_STORAGE_KEY = 'bodegaCart'

// Oversized apparel (2XL and up) costs more to print/stock — passed through
// to the customer as a flat surcharge on the product's base price. Mirrored
// server-side in create-checkout-session, which never trusts this snapshot.
export const SIZE_UPCHARGE_CENTS = 400
const UPCHARGE_SIZES = new Set([
  '2XL', 'XXL',
  '3XL', 'XXXL',
  '4XL', 'XXXXL',
  '5XL', 'XXXXXL',
])
export function isUpchargeSize(size) {
  return !!size && UPCHARGE_SIZES.has(size.trim().toUpperCase())
}

function cartKey(productId, size) {
  return `${productId}|${size || ''}`
}

export function getCart() {
  try {
    const raw = localStorage.getItem(CART_STORAGE_KEY)
    const parsed = raw ? JSON.parse(raw) : []
    return Array.isArray(parsed) ? parsed : []
  } catch (_err) {
    return []
  }
}

function saveCart(cart) {
  localStorage.setItem(CART_STORAGE_KEY, JSON.stringify(cart))
  window.dispatchEvent(new CustomEvent('cart:updated', { detail: { cart } }))
}

// product: a row from the `products` table. size is required when the
// product has sizes. Quantity is capped at the product's tracked inventory,
// if any.
// offerAmountCents is only passed for pricing_mode = 'offer_based' — the
// buyer's chosen price stands in for product.price_cents. Never trusted as
// final: create-checkout-session re-clamps it server-side against the
// product's own offer_min_cents/offer_max_cents before charging anything.
export function addToCart(product, { size = null, quantity = 1, offerAmountCents = null } = {}) {
  const cart = getCart()
  const key = cartKey(product.id, size)
  const existing = cart.find(item => item.key === key)
  const cap = product.inventory_count != null ? product.inventory_count : Infinity

  if (existing) {
    existing.quantity = Math.min(existing.quantity + quantity, cap)
    if (offerAmountCents != null) {
      existing.priceCents = offerAmountCents + (isUpchargeSize(size) ? SIZE_UPCHARGE_CENTS : 0)
      existing.offerAmountCents = offerAmountCents
    }
  } else {
    // Only used client-side as a "does this ship" hint (cartHasPhysicalItems)
    // — checkout always re-resolves both Printful ids fresh from the
    // product row server-side, never trusts this snapshot.
    const printfulVariantId = product.printful_variant_map
      ? (product.printful_variant_map[size || 'default']?.syncVariantId || null)
      : null

    const basePriceCents = offerAmountCents != null ? offerAmountCents : salePriceOrRegular(product)

    cart.push({
      key,
      productId: product.id,
      title: product.title,
      priceCents: basePriceCents + (isUpchargeSize(size) ? SIZE_UPCHARGE_CENTS : 0),
      offerAmountCents,
      category: product.category || null,
      size,
      quantity: Math.min(quantity, cap),
      weightOz: product.weight_oz != null ? product.weight_oz : null,
      printfulVariantId,
      kunaki: !!product.kunaki_ids?.length,
      inventoryCount: product.inventory_count != null ? product.inventory_count : null,
      imageUrl: product.cover_art_url || null,
    })
  }

  saveCart(cart)
  return cart
}

export function removeFromCart(key) {
  const cart = getCart().filter(item => item.key !== key)
  saveCart(cart)
  return cart
}

export function setCartQuantity(key, quantity) {
  const cart = getCart()
  const item = cart.find(i => i.key === key)
  if (!item) return cart

  const cap = item.inventoryCount != null ? item.inventoryCount : Infinity
  const clamped = Math.min(Math.max(1, quantity), cap)

  if (quantity <= 0) {
    return removeFromCart(key)
  }

  item.quantity = clamped
  saveCart(cart)
  return cart
}

export function clearCart() {
  saveCart([])
}

export function cartCount(cart = getCart()) {
  return cart.reduce((sum, item) => sum + item.quantity, 0)
}

export function cartSubtotalCents(cart = getCart()) {
  return cart.reduce((sum, item) => sum + item.priceCents * item.quantity, 0)
}

// A cart item ships if it has a package weight set (self-fulfilled via
// Shippo) or a Printful variant (fulfilled by Printful) — regardless of
// category. Apparel, art, music, and pancho picks can each be physical or
// digital depending on the individual item.
export function cartHasPhysicalItems(cart = getCart()) {
  return cart.some(item => (item.weightOz != null && item.weightOz > 0) || item.printfulVariantId != null || item.kunaki)
}
