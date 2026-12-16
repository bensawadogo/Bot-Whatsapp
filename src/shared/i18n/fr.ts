/**
 * AfriBot — catalogue des messages CLIENT en français (langue de référence).
 *
 * Source de vérité des clés : `MessageKey` est dérivé de cet objet, et les
 * catalogues mooré / dioula doivent déclarer EXACTEMENT les mêmes clés
 * (erreur de compilation sinon).
 *
 * Placeholders : `{nom}` est remplacé par `t(lang, clé, { nom: ... })`.
 * Les mots-clés entre « » (catalogue, menu, aide, annuler...) sont ceux que le
 * bot comprend : ils restent en français dans toutes les langues.
 *
 * Seuls les messages envoyés AU CLIENT sont ici. Les messages destinés au
 * commerçant, au livreur ou à l'onboarding restent en français dans leurs
 * modules.
 */
export const fr = {
  // -------------------------------------------------------------------------
  // ConversationRouter (src/shared/conversation.router.ts)
  // -------------------------------------------------------------------------
  'router.mainMenu': [
    'Bienvenue chez notre boutique ! 👋',
    '',
    '1. « catalogue » — voir les produits et prix',
    '2. « commander » — passer une commande',
    '3. « aide » — parler à un agent humain',
    '4. « langue » — choisir votre langue (Français, Mooré, Dioula)',
    '',
    'À tout moment : « menu » pour revenir ici.',
  ].join('\n'),
  'router.completed': 'Merci pour votre commande ! Tapez "menu" pour recommencer.',
  'router.optOut':
    'Vous êtes désinscrit(e) de nos messages promotionnels. Vos commandes en cours ne sont pas affectées. Tapez « menu » pour revenir.',
  'router.nothingToCancel': 'Aucune commande en cours. Tapez « catalogue » pour voir nos produits.',
  'router.orderHint':
    'Pour commander, tapez d’abord « catalogue » pour voir nos produits, puis répondez avec le numéro du produit qui vous intéresse.',
  'router.stuck': 'Je n’ai pas bien compris. Je vous transfère à un agent humain.',
  'router.closed.title': '🛍 La boutique est fermée pour le moment.',
  'router.closed.hours': 'Nos horaires : {open}h — {close}h.',
  'router.closed.later': 'Vous pourrez commander dès l’ouverture — tapez « menu ».',
  'router.closed.urgent': 'Urgence ? Tapez « aide » pour parler à un agent.',

  // -------------------------------------------------------------------------
  // Choix de la langue (mot-clé global « langue »)
  // -------------------------------------------------------------------------
  'language.menu': 'Choisissez votre langue — répondez avec le chiffre :',
  'language.invalid': 'Répondez 1, 2 ou 3 (ou « menu » pour revenir).',
  'language.changed': '✅ Langue enregistrée : {language}.',

  // -------------------------------------------------------------------------
  // Catalogue (src/modules/catalog/catalog.module.ts)
  // -------------------------------------------------------------------------
  'catalog.empty': 'Aucun produit disponible pour le moment.',
  'catalog.title': 'Notre catalogue',
  'catalog.pageHint': ' (page {page}/{pages} — « suivant » / « precedent »)',
  'catalog.inStock': 'En stock : {stock}',
  'catalog.outOfStock': 'Rupture de stock',
  'catalog.detail': '{name}\n\n{description}\n\nPrix : {price}\n{stock}',
  'catalog.whatNext': 'Que voulez-vous faire ?',
  'catalog.backToMenu': 'Retour au menu. Tapez « catalogue » pour revenir aux produits.',
  'catalog.unknownNumber': 'Numéro inconnu. Tapez « catalogue » pour voir la liste des produits.',
  'catalog.chooseFirst': 'Choisissez d’abord un produit : tapez son numéro (ex: 1).',
  'catalog.unavailable': 'Ce produit n’est plus disponible. Tapez « catalogue ».',
  'catalog.outOfStockNamed': 'Désolé, « {product} » est en rupture de stock.',
  'catalog.askQuantity':
    "Produit : {product}\nPrix : {price}\n\nCombien d'exemplaires ? (tapez un nombre, ou « annuler »)",
  'catalog.noMatch': 'Aucun produit ne correspond. Tapez « catalogue » pour voir toute la liste.',
  'catalog.results': 'Résultats pour « {query} »',

  // -------------------------------------------------------------------------
  // Commande (src/modules/orders/*)
  // -------------------------------------------------------------------------
  'order.wait': 'Une commande est en cours de traitement, patientez quelques secondes.',
  'order.emptyCart': 'Votre panier est vide. Tapez « catalogue » pour choisir un produit.',
  'order.sessionExpired': 'Session expirée. Tapez « catalogue » pour recommencer.',
  'order.cancelled': 'Commande annulée. Tapez « catalogue » pour recommencer.',
  'order.cancelledRef': 'Commande {ref} annulée. Tapez « catalogue » pour recommencer.',
  'order.cannotCancelPaid':
    'Votre commande {ref} est déjà payée et ne peut pas être annulée ici. Contactez le commerçant (tapez « aide »).',
  'order.cannotCancelValidated':
    'Votre commande {ref} est déjà validée et ne peut pas être annulée ici. Contactez le commerçant (tapez « aide »).',
  'order.restart': 'Recommençons : tapez « catalogue » et choisissez un produit.',
  'order.quantityInvalid': 'Tapez un nombre entre 1 et 99 (ou « annuler »).',
  'order.thisProduct': 'ce produit',
  'order.unavailableQuantity':
    "Désolé, « {product} » n'est plus disponible en cette quantité. Tapez « catalogue ».",
  'order.notAvailableIn': "Désolé, « {product} » n'est pas disponible en {quantity} exemplaire(s).",
  'order.askAddress': 'Quelle est l’adresse de livraison ? (quartier, ville, point de repère)',
  'order.backToCatalog':
    'Tapez « catalogue » puis le numéro d’un produit pour l’ajouter au panier.',
  'order.cartCleared': 'Panier vidé. Tapez « catalogue » pour recommencer.',
  'order.editFormat': 'Format : « modifier N Q » (ex : « modifier 2 3 »), Q entre 1 et 99.',
  'order.cart.header': '🛒 Votre panier :',
  'order.cart.total': 'Total : {total}',
  'order.cart.help': [
    '« commander » pour valider, « ajouter » pour un autre produit,',
    '« modifier N Q » pour changer une quantité, « retirer N » pour enlever',
    'une ligne, « vider » pour tout effacer.',
  ].join('\n'),
  'order.addressTooShort':
    'Adresse trop courte : précisez quartier et ville (ex : « Médina, Dakar, près du marché »).',
  'order.recap.header': '📋 Récapitulatif de la commande :',
  'order.recap.delivery': 'Livraison : {address}',
  'order.recap.total': 'Total : {total}',
  'order.recap.payment': [
    'Paiement :',
    '1. À la livraison (espèces)',
    '2. Mobile Money (Wave, Orange, MTN, Moov)',
    '',
    'Répondez 1 ou 2 (ou « annuler »).',
  ].join('\n'),
  'order.payChoiceInvalid':
    'Répondez « 1 » (à la livraison) ou « 2 » (Mobile Money), ou « annuler ».',
  'order.codConfirmed':
    '✅ Commande confirmée !\n\nRéférence : {ref}\nTotal à payer à la livraison : {total}\n\nMerci de votre confiance !',
  'order.alreadyRecorded': 'Votre commande {ref} est déjà enregistrée ✅',
  'order.stockError': 'Désolé : {error}. Tapez « catalogue » pour recommencer.',
  'order.genericError': 'Une erreur est survenue. Tapez « catalogue » pour recommencer.',
  'order.paymentLinkFailed':
    'Votre commande {ref} est enregistrée, mais le lien de paiement n’a pas pu être généré. Répondez « relancer » dans un instant.',

  // -------------------------------------------------------------------------
  // Paiement (src/modules/payments/payment.module.ts)
  // -------------------------------------------------------------------------
  'payment.inProgress':
    'Votre paiement est en cours. Répondez « relancer » pour un nouveau lien, ou « annuler » pour annuler.',
  'payment.orderNotFound': 'Commande introuvable. Tapez « catalogue » pour recommencer.',
  'payment.linkError':
    'Impossible de générer le lien de paiement. Réessayez plus tard ou tapez « aide ».',
  'payment.notPending': "La commande #{ref} n'est plus en attente de paiement (statut : {status}).",
  'payment.alreadyPaid': '✅ La commande #{ref} est déjà payée. Merci !',
  'payment.cod':
    '💵 Paiement à la LIVRAISON pour la commande #{ref}.\nPréparez {total} — le livreur vous les collecte.\n\nTapez « annuler » pour annuler.',
  'payment.link':
    '💳 {provider}\nPour régler votre commande #{ref} ({total}),\ncliquez sur le lien ci-dessous :\n{url}\n\nRépondez « relancer » si le lien ne fonctionne pas.',
  'payment.noOrder': 'Aucune commande en cours. Tapez « catalogue » pour commencer.',
  'payment.cannotCancel':
    'La commande #{ref} ne peut plus être annulée (déjà payée ou traitée). Tapez « aide » pour contacter la boutique.',
  'payment.cancelled': 'Paiement annulé. Commande annulée. Tapez « catalogue » pour recommencer.',
} as const;

/** Clé de message (dérivée du catalogue français). */
export type MessageKey = keyof typeof fr;

/** Forme d'un catalogue de traduction : toutes les clés, aucune en plus. */
export type MessageCatalog = Record<MessageKey, string>;
